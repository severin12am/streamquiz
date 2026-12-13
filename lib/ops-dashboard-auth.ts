// ============================================================
// Ops dashboard gate — local / private tools only.
// If OPS_DASHBOARD_SECRET is unset, all /ops/* routes return 404.
// Secrets are accepted ONLY via request headers (never URL query strings)
// and compared via SHA-256 + timingSafeEqual (no length oracle).
// ============================================================

import { createHash, timingSafeEqual } from 'crypto';

export function isOpsDashboardConfigured(): boolean {
  return Boolean(process.env.OPS_DASHBOARD_SECRET?.trim());
}

/** True when the request presents the matching OPS_DASHBOARD_SECRET header. */
export function authorizeOpsDashboard(req: Request): boolean {
  const secret = process.env.OPS_DASHBOARD_SECRET?.trim();
  if (!secret) return false;

  const key =
    req.headers.get('x-ops-dashboard-secret')?.trim() ||
    req.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim() ||
    '';
  if (!key) return false;
  return secretsMatch(key, secret);
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function secretsMatch(a: string, b: string): boolean {
  if (!a || !b) return false;
  try {
    return timingSafeEqual(sha256(a), sha256(b));
  } catch {
    return false;
  }
}
