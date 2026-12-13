// ============================================================
// API Route: GET /api/billing/status
//
// Current subscription tier + create quota for the signed-in web host.
// Used by the /upgrade page and the create form to show remaining
// quizzes and the right call-to-action.
//
// Returns: {
//   tier, status, currentPeriodEnd, hasStripeCustomer,
//   quota: { allowed, tier, used, limit, remaining }
// }
// ============================================================

import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase-admin';
import { getUserFromRequest } from '@/lib/server-auth';
import { getQuotaSnapshot } from '@/lib/creator-quota';
import { enforce, rateLimitHeaders } from '@/lib/rate-limit';
import {
  getWebSubscription,
  isTestPlanAllowedForEmail,
  tierFromSubscription,
  webQuotaKey,
} from '@/lib/web-subscriptions';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const rl = enforce(req, { name: 'billing-status', limit: 60, windowMs: 60_000 });
  if (!rl.ok) {
    return NextResponse.json(
      { error: 'Too many requests. Please wait a moment and try again.' },
      { status: 429, headers: rateLimitHeaders(rl) },
    );
  }

  const user = await getUserFromRequest(req, () => getSupabaseAdmin());
  if (!user) {
    return NextResponse.json(
      { error: 'You must be signed in.' },
      { status: 401, headers: rateLimitHeaders(rl) },
    );
  }
  const admin = getSupabaseAdmin();

  try {
    const sub = await getWebSubscription(admin, user.id);
    const tier = tierFromSubscription(sub);
    const quota = await getQuotaSnapshot(admin, webQuotaKey(user.id), tier);

    return NextResponse.json(
      {
        tier,
        status: sub?.status ?? 'none',
        currentPeriodEnd: sub?.current_period_end ?? null,
        hasStripeCustomer: Boolean(sub?.stripe_customer_id),
        canSeeTestPlan: isTestPlanAllowedForEmail(user.email),
        quota,
      },
      { headers: rateLimitHeaders(rl) },
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    console.error('[billing/status] Error:', message);
    return NextResponse.json(
      { error: 'Could not load billing status. Please try again.' },
      { status: 500, headers: rateLimitHeaders(rl) },
    );
  }
}
