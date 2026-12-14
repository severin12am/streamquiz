// ============================================================
// WhoSmarter — Bearer-token auth helper for API routes (SERVER ONLY)
//
// Web hosts authenticate with a Supabase Auth JWT (Google sign-in):
//   Authorization: Bearer <access_token>
// Verifies the token against Supabase and returns the user, or null.
// ============================================================

import crypto from 'crypto';
import type { NextRequest } from 'next/server';
import type { SupabaseClient, User } from '@supabase/supabase-js';
import { secretsMatch } from '@/lib/ops-dashboard-auth';

export type BearerAuthResult =
  | { status: 'none' }
  | { status: 'valid'; user: User }
  | { status: 'invalid' };

/**
 * Inspect `Authorization: Bearer <token>` distinguishing "no header sent" from
 * "invalid/expired token sent" so routes never silently fall through to
 * anonymous mode when a caller sends a broken token.
 */
export async function inspectBearerAuth(
  req: NextRequest,
  adminOrFactory: SupabaseClient | (() => SupabaseClient),
): Promise<BearerAuthResult> {
  const authHeader = req.headers.get('authorization') ?? '';
  if (!authHeader.trim()) return { status: 'none' };
  if (!authHeader.toLowerCase().startsWith('bearer ')) return { status: 'invalid' };
  const token = authHeader.slice(7).trim();
  // Reject empty or structurally invalid tokens before hitting Supabase Auth.
  const parts = token.split('.');
  if (!token || parts.length !== 3 || parts.some((p) => p.length === 0)) {
    return { status: 'invalid' };
  }

  const admin = typeof adminOrFactory === 'function' ? adminOrFactory() : adminOrFactory;
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data?.user) return { status: 'invalid' };
  return { status: 'valid', user: data.user };
}

export async function getUserFromRequest(
  req: NextRequest,
  adminOrFactory: SupabaseClient | (() => SupabaseClient),
): Promise<User | null> {
  const res = await inspectBearerAuth(req, adminOrFactory);
  return res.status === 'valid' ? res.user : null;
}

/**
 * Validate an external (iOS / RevenueCat) `X-Quota-Key` header.
 * Never allows the reserved `web:` namespace (prevents draining or enumerating
 * web host quotas) and enforces sane length/character bounds.
 */
export function isValidExternalQuotaKey(key: string): boolean {
  if (!key || key.length > 128) return false;
  if (key === '.' || key === '..') return false;
  if (/^web:/i.test(key)) return false;
  return /^[a-zA-Z0-9_.:$@-]+$/.test(key);
}

/**
 * Optional strict app-secret gate for `X-WhoSmarter-Client: ios`.
 * Inactive (returns true) when `IOS_APP_SECRET` is unset so existing App Store
 * iOS builds continue working without interruption. Once the iOS app ships the
 * `X-WhoSmarter-App-Secret` header, setting `IOS_APP_SECRET` on Netlify locks
 * out spoofed iOS headers immediately.
 */
export function isIosSecretSatisfied(req: NextRequest): boolean {
  const expected = process.env.IOS_APP_SECRET?.trim();
  if (!expected) return true;
  const presented = req.headers.get('x-whosmarter-app-secret')?.trim() ?? '';
  return secretsMatch(presented, expected);
}

function hostTokenSigningSecret(): string {
  return (
    process.env.HOST_TOKEN_SECRET?.trim() ||
    process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ||
    ''
  );
}

/**
 * Stateless per-game HMAC host capability token for anonymous/iOS hosts
 * (`games.host_user_id IS NULL`). Returned by POST /api/create-game and
 * verified via `X-Host-Token` on host-only endpoints (kick-player, PDF rematch).
 */
export function signHostToken(gameId: string): string | null {
  const secret = hostTokenSigningSecret();
  if (!secret || !gameId) return null;
  return crypto
    .createHmac('sha256', secret)
    .update(`host:${gameId}`)
    .digest('hex');
}

export function verifyHostToken(
  gameId: string,
  presented: string | null | undefined,
): boolean {
  if (!presented || !gameId) return false;
  const expected = signHostToken(gameId);
  if (!expected) return false;
  return secretsMatch(presented.trim(), expected);
}
