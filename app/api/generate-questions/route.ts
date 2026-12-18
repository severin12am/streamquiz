// ============================================================
// API Route: POST /api/generate-questions
//
// Pure question generation (no DB write). Used by the REMATCH flow to
// regenerate a fresh set of questions for an existing game. Initial game
// creation goes through /api/create-game instead.
//
// Provider order (xAI → fallback): lib/ai.ts
// Prompt:                          lib/quiz-prompts.ts
// Parsing/validation:              lib/question-generator.ts
// ============================================================

import { after, NextRequest, NextResponse } from 'next/server';
import { validateConfig, generateQuestions } from '@/lib/question-generator';
import { getSupabaseAdmin } from '@/lib/supabase-admin';
import {
  consumeCreateQuota,
  parseExpectedPaidTier,
  refundCreateQuota,
  RevenueCatLookupError,
  type QuotaSnapshot,
  type QuotaTier,
} from '@/lib/creator-quota';
import { fetchTierForWebUser, webQuotaKey } from '@/lib/web-subscriptions';
import {
  inspectBearerAuth,
  isIosSecretSatisfied,
  isValidExternalQuotaKey,
  verifyHostToken,
} from '@/lib/server-auth';
import { enforce, rateLimitHeaders } from '@/lib/rate-limit';
import { isPdfTopic } from '@/lib/pdf-source';
import { insertTelemetryEvent } from '@/lib/telemetry-server';
import { isUuid, platformFromClientHeader } from '@/lib/telemetry-shared';

export const dynamic = 'force-dynamic';

const LIMIT = Number(process.env.RL_GENERATE_LIMIT) || 12;
const WINDOW_MS = Number(process.env.RL_GENERATE_WINDOW_MS) || 60_000;

export async function POST(req: NextRequest) {
  const rl = enforce(req, { name: 'generate-questions', limit: LIMIT, windowMs: WINDOW_MS });
  const clientPlatform = req.headers.get('x-whosmarter-client')?.trim().toLowerCase();
  const isIosClient = clientPlatform === 'ios';
  const platform = platformFromClientHeader(clientPlatform);

  if (!rl.ok) {
    after(() => insertTelemetryEvent({ event: 'create_failed', platform, status: 'rate_limit' }));
    return NextResponse.json(
      { error: 'Too many requests. Please wait a moment and try again.' },
      { status: 429, headers: rateLimitHeaders(rl) },
    );
  }

  // ---- 1. Caller auth (web = verified Bearer; iOS = compatible header / quota key) ----
  const auth = await inspectBearerAuth(req, () => getSupabaseAdmin());
  if (auth.status === 'invalid') {
    return NextResponse.json(
      { error: 'Your session has expired. Please sign in again.' },
      { status: 401, headers: rateLimitHeaders(rl) },
    );
  }
  const hostUserId = auth.status === 'valid' ? auth.user.id : null;
  const rawQuotaKey = req.headers.get('x-quota-key')?.trim() ?? '';

  if (!hostUserId) {
    if (!isIosClient && !rawQuotaKey) {
      return NextResponse.json(
        { error: 'You must be signed in to generate questions.' },
        { status: 401, headers: rateLimitHeaders(rl) },
      );
    }
    if (!isIosSecretSatisfied(req)) {
      return NextResponse.json(
        { error: 'Unauthorized client.' },
        { status: 401, headers: rateLimitHeaders(rl) },
      );
    }
    if (!rawQuotaKey && process.env.REQUIRE_IOS_QUOTA_KEY?.trim() === '1') {
      return NextResponse.json(
        { error: 'Quota key required.' },
        { status: 401, headers: rateLimitHeaders(rl) },
      );
    }
  }

  const admin = getSupabaseAdmin();

  let consumedQuotaKey: string | null = null;
  let consumedTier: QuotaTier | null = null;

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400, headers: rateLimitHeaders(rl) });
  }
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400, headers: rateLimitHeaders(rl) });
  }
  const body = rawBody as Record<string, unknown>;

  try {
    // ---- 2. PDF rematch: load stored source_text server-side with host auth check ----
    const gameId = typeof body.game_id === 'string' ? body.game_id.trim() : '';
    if (gameId && !body.source_text) {
      if (!isUuid(gameId)) {
        return NextResponse.json(
          { error: 'Invalid game_id.' },
          { status: 400, headers: rateLimitHeaders(rl) },
        );
      }

      const { data: row } = await admin
        .from('games')
        .select('source_text, topic, host_user_id')
        .eq('id', gameId)
        .maybeSingle();

      const gameHostUserId =
        row && typeof (row as { host_user_id?: unknown }).host_user_id === 'string'
          ? (row as { host_user_id: string }).host_user_id
          : null;

      // Prevent cross-game PDF exfiltration: web games require matching host JWT;
      // anonymous/iOS games verify signed `X-Host-Token` when presented (or
      // always when REQUIRE_IOS_HOST_TOKEN === '1').
      if (gameHostUserId) {
        if (gameHostUserId !== hostUserId) {
          return NextResponse.json(
            { error: 'Not authorized to regenerate this quiz.' },
            { status: 403, headers: rateLimitHeaders(rl) },
          );
        }
      } else if (row) {
        const hostToken = req.headers.get('x-host-token')?.trim() ?? '';
        if (hostToken) {
          if (!verifyHostToken(gameId, hostToken)) {
            return NextResponse.json(
              { error: 'Not authorized to regenerate this quiz.' },
              { status: 403, headers: rateLimitHeaders(rl) },
            );
          }
        } else if (process.env.REQUIRE_IOS_HOST_TOKEN?.trim() === '1') {
          return NextResponse.json(
            { error: 'Not authorized to regenerate this quiz.' },
            { status: 403, headers: rateLimitHeaders(rl) },
          );
        }
      }

      // Check private `game_sources` table first (v20), falling back to legacy `games.source_text`.
      let stored = '';
      const srcRes = await admin
        .from('game_sources')
        .select('source_text')
        .eq('game_id', gameId)
        .maybeSingle();
      if (!srcRes.error && srcRes.data && typeof (srcRes.data as { source_text?: unknown }).source_text === 'string') {
        stored = String((srcRes.data as { source_text: string }).source_text).trim();
      } else if (row && typeof (row as { source_text?: unknown }).source_text === 'string') {
        stored = String((row as { source_text: string }).source_text).trim();
      }

      const rowTopic =
        row && typeof (row as { topic?: unknown }).topic === 'string'
          ? String((row as { topic: string }).topic)
          : '';
      if (stored) {
        body.source_text = stored;
        if (typeof body.topic !== 'string' || !body.topic.trim()) {
          body.topic = rowTopic || body.topic;
        }
      } else if (isPdfTopic(String(body.topic ?? rowTopic))) {
        return NextResponse.json(
          { error: 'PDF source unavailable for rematch.' },
          { status: 409, headers: rateLimitHeaders(rl) },
        );
      }
    }

    const validation = validateConfig(body);
    if (!validation.ok) {
      after(() => insertTelemetryEvent({ event: 'create_failed', platform, status: 'validation' }));
      return NextResponse.json({ error: validation.error }, { status: 400, headers: rateLimitHeaders(rl) });
    }

    // ---- 3. Rematch quota (web host ALWAYS takes precedence over X-Quota-Key) ----
    let quota: QuotaSnapshot | null = null;
    if (hostUserId) {
      const tier = await fetchTierForWebUser(admin, hostUserId);
      const key = webQuotaKey(hostUserId);
      quota = await consumeCreateQuota(admin, key, tier);
      if (!quota) {
        after(() => insertTelemetryEvent({ event: 'quota_exceeded', platform, status: 'rematch' }));
        return NextResponse.json(
          { error: 'Create quota exceeded', code: 'quota_exceeded' },
          { status: 402, headers: rateLimitHeaders(rl) },
        );
      }
      consumedQuotaKey = key;
      consumedTier = quota.tier;
    } else if (rawQuotaKey) {
      if (!isValidExternalQuotaKey(rawQuotaKey)) {
        return NextResponse.json(
          { error: 'Invalid quota key.' },
          { status: 400, headers: rateLimitHeaders(rl) },
        );
      }
      const expectedTier = parseExpectedPaidTier(req.headers.get('x-expected-tier'));
      quota = await consumeCreateQuota(admin, rawQuotaKey, undefined, expectedTier);
      if (!quota) {
        after(() => insertTelemetryEvent({ event: 'quota_exceeded', platform, status: 'rematch' }));
        return NextResponse.json(
          { error: 'Create quota exceeded', code: 'quota_exceeded' },
          { status: 402, headers: rateLimitHeaders(rl) },
        );
      }
      consumedQuotaKey = rawQuotaKey;
      consumedTier = quota.tier;
    }

    const { questions } = await generateQuestions(validation.config);
    consumedQuotaKey = null;
    consumedTier = null;

    return NextResponse.json(
      { questions, ...(quota ? { quota } : {}) },
      { headers: rateLimitHeaders(rl) },
    );
  } catch (err) {
    if (consumedQuotaKey && consumedTier) {
      await refundCreateQuota(admin, consumedQuotaKey, consumedTier);
    }
    const message = err instanceof Error ? err.message : 'Unknown error';
    console.error('[generate-questions] Error:', message);
    if (err instanceof RevenueCatLookupError) {
      return NextResponse.json(
        { error: 'Subscription verification temporarily unavailable. Please try again.' },
        { status: 503, headers: rateLimitHeaders(rl) },
      );
    }
    after(() => insertTelemetryEvent({ event: 'create_failed', platform, status: 'generate' }));
    return NextResponse.json(
      { error: 'Failed to generate questions. Please try again.' },
      { status: 500, headers: rateLimitHeaders(rl) },
    );
  }
}
