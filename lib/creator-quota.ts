// ============================================================
// WhoSmarter — server-side creator quota (SERVER ONLY)
//
// Authoritative create-quiz counters, keyed by:
//   • iOS: the RevenueCat app user ID (`X-Quota-Key` header). Tier is
//     resolved from RevenueCat via REVENUECAT_SECRET_API_KEY.
//   • Web: 'web:{auth uid}'. Tier is resolved from the Stripe-backed
//     `web_subscriptions` table (see lib/web-subscriptions.ts) and passed
//     in as the pre-resolved `tier` argument.
//
// Limits live in lib/billing-plans.ts and MUST stay in sync with the
// iOS app: free = 5 (lifetime trial), basic = 30/mo, premium = 300/mo.
//
// Uses the SERVICE ROLE Supabase client — RLS forbids anon/authenticated
// access to `creator_quota` by design.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';
import { FREE_TRIAL_CREATES, PLANS } from '@/lib/billing-plans';

export type QuotaTier = 'free' | 'basic' | 'premium';

export interface QuotaSnapshot {
  allowed: boolean;
  tier: QuotaTier;
  used: number;
  limit: number;
  remaining: number;
}

const BASIC_MONTHLY_GAMES = PLANS.basic.monthlyQuizzes;
const PREMIUM_MONTHLY_GAMES = PLANS.premium.monthlyQuizzes;

export function currentUtcMonth(d = new Date()): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function monthlyLimit(tier: QuotaTier): number | null {
  if (tier === 'basic') return BASIC_MONTHLY_GAMES;
  if (tier === 'premium') return PREMIUM_MONTHLY_GAMES;
  return null;
}

function snapshot(tier: QuotaTier, used: number, limit: number): QuotaSnapshot {
  const remaining = Math.max(0, limit - used);
  return { allowed: remaining > 0, tier, used, limit, remaining };
}

const TIER_RANK: Record<QuotaTier, number> = {
  free: 0,
  basic: 1,
  premium: 2,
};

export function parseExpectedPaidTier(
  raw: string | null | undefined,
): Exclude<QuotaTier, 'free'> | undefined {
  const v = raw?.trim().toLowerCase();
  if (v === 'premium') return 'premium';
  if (v === 'basic') return 'basic';
  return undefined;
}

/** Raised when RevenueCat REST lookup fails transiently (5xx / timeout / network). */
export class RevenueCatLookupError extends Error {
  readonly code = 'revenuecat_unavailable';
  constructor(message = 'RevenueCat subscription lookup failed') {
    super(message);
    this.name = 'RevenueCatLookupError';
  }
}

async function fetchTierFromRevenueCatOnce(
  quotaKey: string,
  secret: string,
): Promise<QuotaTier> {
  let res: Response;
  try {
    res = await fetch(
      `https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(quotaKey)}`,
      {
        headers: { Authorization: `Bearer ${secret}` },
        cache: 'no-store',
        signal: AbortSignal.timeout(5_000),
      },
    );
  } catch (err) {
    throw new RevenueCatLookupError(
      err instanceof Error ? err.message : 'RevenueCat request failed',
    );
  }

  // 404 simply means this anonymous user has never had a RevenueCat record yet.
  if (res.status === 404) return 'free';
  if (!res.ok) {
    throw new RevenueCatLookupError(`RevenueCat returned HTTP ${res.status}`);
  }

  type RcEntitlement = {
    expires_date?: string | null;
    grace_period_expires_date?: string | null;
  };
  let data: {
    subscriber?: { entitlements?: Record<string, RcEntitlement> };
  };
  try {
    data = (await res.json()) as typeof data;
  } catch {
    throw new RevenueCatLookupError('RevenueCat returned invalid JSON');
  }

  const entitlements = data.subscriber?.entitlements ?? {};
  // Normalize keys case-insensitively to match the iOS client (tolerate casing drift).
  const normalized = new Map<string, RcEntitlement>();
  for (const [key, val] of Object.entries(entitlements)) {
    if (val) normalized.set(key.toLowerCase(), val);
  }
  const now = Date.now();
  const active = (id: string) => {
    const e = normalized.get(id);
    if (!e) return false;
    if (!e.expires_date) return true;
    const exp = new Date(e.expires_date).getTime();
    if (Number.isFinite(exp) && exp > now) return true;
    if (e.grace_period_expires_date) {
      const grace = new Date(e.grace_period_expires_date).getTime();
      if (Number.isFinite(grace) && grace > now) return true;
    }
    return false;
  };
  if (active('premium')) return 'premium';
  if (active('basic')) return 'basic';
  return 'free';
}

/** Resolve subscription tier from RevenueCat REST API (authoritative). */
export async function fetchTierFromRevenueCat(
  quotaKey: string,
  expectedPaidTier?: Exclude<QuotaTier, 'free'>,
): Promise<QuotaTier> {
  const secret = process.env.REVENUECAT_SECRET_API_KEY?.trim();
  // Local device fallback keys cannot hold a RevenueCat subscription; skip the
  // network call so we never create synthetic RC subscribers or 503 free users.
  if (!secret || !quotaKey || /^device:/i.test(quotaKey)) return 'free';

  const first = await fetchTierFromRevenueCatOnce(quotaKey, secret);
  if (expectedPaidTier && TIER_RANK[first] < TIER_RANK[expectedPaidTier]) {
    // One short retry absorbs StoreKit -> RevenueCat propagation lag right after purchase.
    await new Promise((r) => setTimeout(r, 2_500));
    return fetchTierFromRevenueCatOnce(quotaKey, secret);
  }
  return first;
}

interface QuotaRow {
  free_used: number;
  monthly_used: number;
  month_key: string;
}

async function readRow(supabase: SupabaseClient, quotaKey: string): Promise<QuotaRow> {
  const { data, error } = await supabase
    .from('creator_quota')
    .select('free_used, monthly_used, month_key')
    .eq('quota_key', quotaKey)
    .maybeSingle();
  if (error) throw error;
  const month = currentUtcMonth();
  if (!data) return { free_used: 0, monthly_used: 0, month_key: month };
  if (data.month_key !== month) {
    return { free_used: data.free_used, monthly_used: 0, month_key: month };
  }
  return data as QuotaRow;
}

function isMissingRpcError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  return (
    err.code === '42883' ||
    err.code === 'PGRST202' ||
    Boolean(err.message && /could not find the function/i.test(err.message))
  );
}

/** Read-only quota check (no increment). For GET /api/quota. */
export async function getQuotaSnapshot(
  supabase: SupabaseClient,
  quotaKey: string,
  tier?: QuotaTier,
): Promise<QuotaSnapshot> {
  const resolvedTier = tier ?? (await fetchTierFromRevenueCat(quotaKey));
  const row = await readRow(supabase, quotaKey);
  const monthly = monthlyLimit(resolvedTier);
  if (monthly != null) return snapshot(resolvedTier, row.monthly_used, monthly);
  return snapshot(resolvedTier, row.free_used, FREE_TRIAL_CREATES);
}

/**
 * Atomically check + consume one create. Returns null when quota is exceeded.
 * Uses the atomic Postgres RPC `consume_create_quota` when deployed (v20),
 * with a safe fallback when running against an older schema during rollout.
 * Call BEFORE generating AI questions / inserting the game row, and call
 * `refundCreateQuota` if downstream generation/insert fails.
 */
export async function consumeCreateQuota(
  supabase: SupabaseClient,
  quotaKey: string,
  presetTier?: QuotaTier,
  expectedPaidTier?: Exclude<QuotaTier, 'free'>,
): Promise<QuotaSnapshot | null> {
  if (!quotaKey) return null;
  const tier = presetTier ?? (await fetchTierFromRevenueCat(quotaKey, expectedPaidTier));
  const month = currentUtcMonth();
  const monthly = monthlyLimit(tier);
  const isPaid = monthly != null;
  const limit = isPaid ? monthly : FREE_TRIAL_CREATES;

  // 1. Atomic Postgres RPC path (immune to concurrent check-then-write races)
  const rpcRes = await supabase.rpc('consume_create_quota', {
    p_quota_key: quotaKey,
    p_month_key: month,
    p_is_paid: isPaid,
    p_limit: limit,
  });

  if (!rpcRes.error && rpcRes.data != null) {
    const row = Array.isArray(rpcRes.data) ? rpcRes.data[0] : rpcRes.data;
    const allowed = Boolean((row as { allowed?: boolean } | null)?.allowed);
    const used = Number((row as { used?: number } | null)?.used ?? 0);
    if (!allowed) return null;
    return snapshot(tier, used, limit);
  }
  if (rpcRes.error && !isMissingRpcError(rpcRes.error)) {
    throw rpcRes.error;
  }

  // 2. Fallback path before v20 migration is applied
  const row = await readRow(supabase, quotaKey);
  if (isPaid) {
    const used = row.month_key === month ? row.monthly_used : 0;
    if (used >= limit) return null;
    const nextUsed = used + 1;
    const { error } = await supabase.from('creator_quota').upsert(
      {
        quota_key: quotaKey,
        free_used: row.free_used,
        monthly_used: nextUsed,
        month_key: month,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'quota_key' },
    );
    if (error) throw error;
    return snapshot(tier, nextUsed, limit);
  }

  if (row.free_used >= limit) return null;
  const nextFree = row.free_used + 1;
  const { error } = await supabase.from('creator_quota').upsert(
    {
      quota_key: quotaKey,
      free_used: nextFree,
      monthly_used: row.month_key === month ? row.monthly_used : 0,
      month_key: month,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'quota_key' },
  );
  if (error) throw error;
  return snapshot(tier, nextFree, limit);
}

/**
 * Best-effort refund of one consumed create credit when AI generation or DB
 * insert fails after `consumeCreateQuota` succeeded.
 */
export async function refundCreateQuota(
  supabase: SupabaseClient,
  quotaKey: string,
  tier: QuotaTier,
): Promise<void> {
  if (!quotaKey) return;
  const month = currentUtcMonth();
  const isPaid = monthlyLimit(tier) != null;
  try {
    const rpcRes = await supabase.rpc('refund_create_quota', {
      p_quota_key: quotaKey,
      p_month_key: month,
      p_is_paid: isPaid,
    });
    if (!rpcRes.error) return;
    if (!isMissingRpcError(rpcRes.error)) {
      console.warn('[creator-quota] refund RPC failed:', rpcRes.error.message);
      return;
    }

    // Fallback before v20 SQL is deployed
    const row = await readRow(supabase, quotaKey);
    const nextFree = isPaid ? row.free_used : Math.max(0, row.free_used - 1);
    const nextMonthly =
      isPaid && row.month_key === month ? Math.max(0, row.monthly_used - 1) : row.monthly_used;
    await supabase.from('creator_quota').upsert(
      {
        quota_key: quotaKey,
        free_used: nextFree,
        monthly_used: nextMonthly,
        month_key: month,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'quota_key' },
    );
  } catch (err) {
    console.warn('[creator-quota] refund failed:', err);
  }
}
