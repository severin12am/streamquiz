// ============================================================
// WhoSmarter — web subscription state (SERVER ONLY)
//
// Reads/writes the `web_subscriptions` table (Stripe-backed tier for
// web hosts, keyed by Supabase auth uid). Uses the SERVICE ROLE client —
// RLS forbids anon/authenticated access by design.
//
// The webhook (/api/stripe/webhook) is the source of truth for writes;
// the quota path only READS the cached tier (no Stripe call per create).
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';
import type { QuotaTier } from '@/lib/creator-quota';
import { isPaidPlan, PLANS, TEST_PLAN, type PaidPlan } from '@/lib/billing-plans';

export interface WebSubscriptionRow {
  user_id: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  tier: 'free' | 'basic' | 'premium';
  status: string;
  current_period_end: string | null;
}

/** Quota key for web users; never collides with RevenueCat app user ids. */
export function webQuotaKey(userId: string): string {
  return `web:${userId}`;
}

/** Subscription statuses that keep paid entitlements on. `past_due` gets a
 * grace period until current_period_end so a single failed charge doesn't
 * instantly lock a paying user out mid-cycle. */
const ENTITLED_STATUSES = new Set(['active', 'trialing', 'past_due']);
const ACTIVE_STATUSES = new Set(['active', 'trialing']);

export function isEntitledStatus(status: string): boolean {
  return ENTITLED_STATUSES.has(status);
}

export function isActiveStatus(status: string): boolean {
  return ACTIVE_STATUSES.has(status);
}

/**
 * The temporary $1 Live Mode test SKU is disabled in production by default.
 * It is ONLY enabled when `ENABLE_TEST_PLAN=1` AND the signed-in host's email
 * is explicitly allowlisted in `ADMIN_TEST_EMAILS` (comma-separated).
 */
export function isTestPlanAllowedForEmail(email: string | null | undefined): boolean {
  if (process.env.ENABLE_TEST_PLAN?.trim() !== '1') return false;
  if (!email) return false;
  const allowRaw = process.env.ADMIN_TEST_EMAILS?.trim();
  if (!allowRaw) return false;
  const target = email.trim().toLowerCase();
  const allowed = allowRaw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return allowed.includes(target);
}

/** Minimal Stripe Subscription shape needed for pure plan/period extraction. */
export interface StripeSubLike {
  id: string;
  status: string;
  metadata?: Record<string, string | undefined> | null;
  items?: {
    data?: Array<{
      price?: { unit_amount?: number | null } | null;
      current_period_end?: number | null;
    }>;
  } | null;
  current_period_end?: number | null;
}

/**
 * Resolve plan from Stripe subscription price FIRST (so upgrades/downgrades
 * made in the Stripe Billing Portal take effect even when stale metadata
 * remains on the subscription), falling back to metadata when custom/couponed
 * prices are used.
 */
export function planFromStripeSubscription(sub: StripeSubLike): PaidPlan | null {
  const amount = sub.items?.data?.[0]?.price?.unit_amount ?? null;
  if (amount === PLANS.premium.priceCents) return 'premium';
  if (amount === PLANS.basic.priceCents) return 'basic';
  if (amount === TEST_PLAN.priceCents && sub.metadata?.whosmarter_plan === TEST_PLAN.grantsTier) {
    return TEST_PLAN.grantsTier;
  }
  const fromMeta = sub.metadata?.whosmarter_plan;
  if (isPaidPlan(fromMeta)) return fromMeta;
  return null;
}

/** Read current_period_end from subscription item (Stripe 2025+) or legacy top-level field. */
export function periodEndIsoFromSubscription(sub: StripeSubLike): string | null {
  const unix = sub.items?.data?.[0]?.current_period_end ?? sub.current_period_end ?? null;
  return typeof unix === 'number' && Number.isFinite(unix)
    ? new Date(unix * 1000).toISOString()
    : null;
}

export async function getWebSubscription(
  supabase: SupabaseClient,
  userId: string,
): Promise<WebSubscriptionRow | null> {
  const { data, error } = await supabase
    .from('web_subscriptions')
    .select('user_id, stripe_customer_id, stripe_subscription_id, tier, status, current_period_end')
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw error;
  return (data as WebSubscriptionRow | null) ?? null;
}

/** Resolve the effective tier from a cached subscription row. */
export function tierFromSubscription(row: WebSubscriptionRow | null): QuotaTier {
  if (!row || !isPaidPlan(row.tier)) return 'free';
  if (!ENTITLED_STATUSES.has(row.status)) return 'free';
  if (row.current_period_end) {
    const endMs = new Date(row.current_period_end).getTime();
    if (!Number.isFinite(endMs)) return 'free';
    // 24h grace over the recorded period end covers webhook delivery lag
    // around renewals.
    const graceMs = 24 * 60 * 60 * 1000;
    if (endMs + graceMs < Date.now()) {
      return 'free';
    }
  } else if (row.status === 'past_due') {
    // Without a recorded period end, past_due cannot grant an open-ended grace period.
    return 'free';
  }
  return row.tier;
}

/** One-call helper for the hot path (create-game / generate-questions). */
export async function fetchTierForWebUser(
  supabase: SupabaseClient,
  userId: string,
): Promise<QuotaTier> {
  return tierFromSubscription(await getWebSubscription(supabase, userId));
}

export async function upsertWebSubscription(
  supabase: SupabaseClient,
  row: {
    user_id: string;
    stripe_customer_id?: string | null;
    stripe_subscription_id?: string | null;
    tier: 'free' | 'basic' | 'premium';
    status: string;
    current_period_end?: string | null;
  },
): Promise<void> {
  const { error } = await supabase.from('web_subscriptions').upsert(
    { ...row, updated_at: new Date().toISOString() },
    { onConflict: 'user_id' },
  );
  if (error) throw error;
}
