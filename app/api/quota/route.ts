// ============================================================
// API Route: GET /api/quota
//
// Read-only creator-quota lookup (no increment). Lets the iOS app refresh
// remaining create counts on launch. Keyed by the `X-Quota-Key` header
// (RevenueCat app user ID). If the app skips this, it gets quota from
// create-game / generate-questions responses instead.
//
// Returns: { quota: { allowed, tier, used, limit, remaining } }
// ============================================================

import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase-admin';
import { getQuotaSnapshot, RevenueCatLookupError } from '@/lib/creator-quota';
import { enforce, rateLimitHeaders } from '@/lib/rate-limit';
import { isIosSecretSatisfied, isValidExternalQuotaKey } from '@/lib/server-auth';

export const dynamic = 'force-dynamic';

const LIMIT = Number(process.env.RL_QUOTA_LIMIT) || 30;
const WINDOW_MS = Number(process.env.RL_QUOTA_WINDOW_MS) || 60_000;

export async function GET(req: NextRequest) {
  const rl = enforce(req, { name: 'quota', limit: LIMIT, windowMs: WINDOW_MS });
  if (!rl.ok) {
    return NextResponse.json(
      { error: 'Too many requests' },
      { status: 429, headers: rateLimitHeaders(rl) },
    );
  }

  if (!isIosSecretSatisfied(req)) {
    return NextResponse.json(
      { error: 'Unauthorized client' },
      { status: 401, headers: rateLimitHeaders(rl) },
    );
  }

  const quotaKey = req.headers.get('x-quota-key')?.trim() ?? '';
  if (!quotaKey) {
    return NextResponse.json(
      { error: 'Missing quota key' },
      { status: 400, headers: rateLimitHeaders(rl) },
    );
  }
  // Never allow enumerating web users (`web:<uid>`) through this iOS endpoint.
  if (!isValidExternalQuotaKey(quotaKey)) {
    return NextResponse.json(
      { error: 'Invalid quota key' },
      { status: 400, headers: rateLimitHeaders(rl) },
    );
  }

  try {
    const quota = await getQuotaSnapshot(getSupabaseAdmin(), quotaKey);
    return NextResponse.json({ quota }, { headers: rateLimitHeaders(rl) });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    console.error('[quota] Error:', message);
    if (err instanceof RevenueCatLookupError) {
      return NextResponse.json(
        { error: 'Subscription lookup temporarily unavailable' },
        { status: 503, headers: rateLimitHeaders(rl) },
      );
    }
    return NextResponse.json(
      { error: 'Failed to load quota' },
      { status: 500, headers: rateLimitHeaders(rl) },
    );
  }
}
