// ============================================================
// API Route: POST /api/create-game
//
// The SINGLE server-side chokepoint for creating a game:
//   1. Rate-limit by client IP (anti-spam).
//   2. Generate questions via the AI provider chain (xAI → fallback).
//   3. Insert the game row using the SERVICE ROLE client.
//
// Why server-side? RLS now FORBIDS anonymous INSERTs into `games`
// (see supabase/migration-v11-rls-hardening.sql), so games can only be
// created here. That makes the rate limit un-bypassable (a client can't
// just INSERT directly with the anon key) and stops spam game creation.
//
// Returns: { gameId, questions, provider }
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
  signHostToken,
} from '@/lib/server-auth';
import { enforce, rateLimitHeaders } from '@/lib/rate-limit';
import { insertTelemetryEvent } from '@/lib/telemetry-server';
import { platformFromClientHeader } from '@/lib/telemetry-shared';
import { notifyPublicGamesListingChanged } from '@/lib/indexnow';
import type { GameMode } from '@/lib/types';

export const dynamic = 'force-dynamic';

// Creating a game is heavy (an LLM call + a DB write), so keep this tight.
// Override via env if you need a different ceiling.
const LIMIT = Number(process.env.RL_CREATE_GAME_LIMIT) || 6;
const WINDOW_MS = Number(process.env.RL_CREATE_GAME_WINDOW_MS) || 60_000;

function validGameMode(v: unknown): GameMode {
  return v === 'hardcore' || v === 'think' || v === 'classic' ? v : 'regular';
}

/** Clamp host answer window to [5, 30]; default 20. */
function validAnswerSeconds(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return 20;
  return Math.min(30, Math.max(5, Math.round(n)));
}

export async function POST(req: NextRequest) {
  // ---- 1. Rate limit ----
  const rl = enforce(req, { name: 'create-game', limit: LIMIT, windowMs: WINDOW_MS });
  const clientPlatform = req.headers.get('x-whosmarter-client')?.trim().toLowerCase();
  const isIosClient = clientPlatform === 'ios';
  const platform = platformFromClientHeader(clientPlatform);

  if (!rl.ok) {
    after(() =>
      insertTelemetryEvent({
        event: 'create_failed',
        platform,
        status: 'rate_limit',
      }),
    );
    return NextResponse.json(
      { error: 'Too many games created. Please wait a moment and try again.' },
      { status: 429, headers: rateLimitHeaders(rl) },
    );
  }

  // ---- 2. Host identity (web = Google JWT; iOS = compatible header + optional IOS_APP_SECRET) ----
  const auth = await inspectBearerAuth(req, () => getSupabaseAdmin());
  if (auth.status === 'invalid') {
    return NextResponse.json(
      { error: 'Your session has expired. Please sign in again.' },
      { status: 401, headers: rateLimitHeaders(rl) },
    );
  }

  let hostUserId: string | null = null;
  if (auth.status === 'valid') {
    hostUserId = auth.user.id;
  } else if (!isIosClient || !isIosSecretSatisfied(req)) {
    return NextResponse.json(
      { error: 'You must be signed in to create a game.' },
      { status: 401, headers: rateLimitHeaders(rl) },
    );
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
    // ---- 3. Validate ----
    const validation = validateConfig(body);
    if (!validation.ok) {
      after(() => insertTelemetryEvent({ event: 'create_failed', platform, status: 'validation' }));
      return NextResponse.json({ error: validation.error }, { status: 400, headers: rateLimitHeaders(rl) });
    }

    // ---- 3a. Server-side create quota ----
    // Authenticated web host ALWAYS uses `web:{hostUserId}` (X-Quota-Key
    // cannot override a signed-in host or spoof the `web:` namespace).
    const rawQuotaKey = req.headers.get('x-quota-key')?.trim() ?? '';
    let quota: QuotaSnapshot | null = null;

    if (hostUserId) {
      const tier = await fetchTierForWebUser(admin, hostUserId);
      const key = webQuotaKey(hostUserId);
      quota = await consumeCreateQuota(admin, key, tier);
      if (quota) {
        consumedQuotaKey = key;
        consumedTier = quota.tier;
      }
    } else if (rawQuotaKey) {
      if (!isValidExternalQuotaKey(rawQuotaKey)) {
        return NextResponse.json(
          { error: 'Invalid quota key.' },
          { status: 400, headers: rateLimitHeaders(rl) },
        );
      }
      const expectedTier = parseExpectedPaidTier(req.headers.get('x-expected-tier'));
      quota = await consumeCreateQuota(admin, rawQuotaKey, undefined, expectedTier);
      if (quota) {
        consumedQuotaKey = rawQuotaKey;
        consumedTier = quota.tier;
      }
    } else if (process.env.REQUIRE_IOS_QUOTA_KEY?.trim() === '1') {
      return NextResponse.json(
        { error: 'Quota key required.' },
        { status: 401, headers: rateLimitHeaders(rl) },
      );
    }

    if ((hostUserId || rawQuotaKey) && !quota) {
      after(() =>
        insertTelemetryEvent({
          event: 'quota_exceeded',
          platform,
          status: 'create',
        }),
      );
      return NextResponse.json(
        { error: 'Create quota exceeded', code: 'quota_exceeded' },
        { status: 402, headers: rateLimitHeaders(rl) },
      );
    }

    let questions;
    let provider;
    try {
      ({ questions, provider } = await generateQuestions(validation.config));
    } catch (genErr) {
      after(() => insertTelemetryEvent({ event: 'create_failed', platform, status: 'generate' }));
      throw genErr;
    }

    // ---- 4. Insert the game (service role bypasses RLS) ----
    const camerasEnabled = Boolean((body as Record<string, unknown>).cameras_enabled);
    const gameMode = validGameMode((body as Record<string, unknown>).game_mode);
    const answerSecs = validAnswerSeconds((body as Record<string, unknown>).answer_seconds);
    // Default private (invite only). Clients send is_public: true only when
    // "Invite only" is turned off under More.
    const isPublic = Boolean((body as Record<string, unknown>).is_public);
    const numQuestions = questions.length;
    const sourceText = validation.config.sourceText ?? null;

    // Probe whether the private `game_sources` table (v20) exists BEFORE
    // inserting `games`. If v20 SQL hasn't been applied yet, put `source_text`
    // directly on the initial INSERT (a post-insert UPDATE would be rejected
    // by v19's `games_lock_setup_columns_trg` BEFORE UPDATE trigger).
    let hasGameSources = false;
    if (sourceText) {
      const { error: probeErr } = await admin.from('game_sources').select('game_id').limit(0);
      hasGameSources = !probeErr || (probeErr.code !== '42P01' && probeErr.code !== 'PGRST205');
      if (!hasGameSources) {
        console.warn('[create-game] game_sources table missing; storing on games.source_text until v20 SQL runs');
      }
    }

    // Store PDF source_text in private service-role-only `game_sources` table
    // when v20 is installed (fixes anonymous PDF dump via RLS).
    const { data, error } = await admin
      .from('games')
      .insert({
        topic: validation.config.topic,
        difficulty: validation.config.difficulty,
        num_questions: numQuestions,
        mc_mode: validation.config.mcMode,
        game_mode: gameMode,
        answer_seconds: answerSecs,
        cameras_enabled: camerasEnabled,
        is_public: isPublic,
        questions,
        status: 'waiting',
        phase: 'waiting',
        host_user_id: hostUserId,
        source_text: sourceText && !hasGameSources ? sourceText : null,
      })
      .select('id')
      .single();

    if (error || !data) {
      after(() => insertTelemetryEvent({ event: 'create_failed', platform, status: 'insert' }));
      throw new Error(error?.message ?? 'Failed to create the game.');
    }

    const gameId = (data as { id: string }).id;

    if (sourceText && hasGameSources) {
      const { error: srcErr } = await admin
        .from('game_sources')
        .insert({ game_id: gameId, source_text: sourceText });
      if (srcErr) {
        console.error('[create-game] Failed to store game_sources:', srcErr.message);
      }
    }

    // Success — keep consumed quota.
    consumedQuotaKey = null;
    consumedTier = null;

    // Privacy-safe product metrics (no topic, email, host_user_id, or IP).
    const bodyLocale =
      typeof (body as Record<string, unknown>).locale === 'string'
        ? String((body as Record<string, unknown>).locale).trim().slice(0, 8)
        : null;
    after(() =>
      insertTelemetryEvent({
        event: 'game_created',
        game_ref: gameId,
        platform,
        locale: bodyLocale || null,
        difficulty: validation.config.difficulty,
        game_mode: gameMode,
        mc_mode: validation.config.mcMode,
        cameras_on: camerasEnabled,
        num_questions: numQuestions,
        player_count: 1,
        is_public: isPublic,
      }),
    );

    // Public games appear on the home listing — nudge Bing to recrawl it.
    // Do not submit /game/{id} (ephemeral rooms; disallowed in robots.txt).
    if (isPublic) {
      after(() => notifyPublicGamesListingChanged());
    }

    const hostToken = !hostUserId ? signHostToken(gameId) : null;

    return NextResponse.json(
      {
        gameId,
        questions,
        provider,
        ...(quota ? { quota } : {}),
        ...(hostToken ? { host_token: hostToken } : {}),
      },
      { headers: rateLimitHeaders(rl) },
    );
  } catch (err) {
    if (consumedQuotaKey && consumedTier) {
      await refundCreateQuota(admin, consumedQuotaKey, consumedTier);
    }
    const message = err instanceof Error ? err.message : 'Unknown error';
    console.error('[create-game] Error:', message);
    if (err instanceof RevenueCatLookupError) {
      return NextResponse.json(
        { error: 'Subscription verification temporarily unavailable. Please try again.' },
        { status: 503, headers: rateLimitHeaders(rl) },
      );
    }
    return NextResponse.json(
      { error: 'Failed to create the quiz. Please try again.' },
      { status: 500, headers: rateLimitHeaders(rl) },
    );
  }
}
