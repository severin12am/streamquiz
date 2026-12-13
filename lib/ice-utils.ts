// ============================================================
// WhoSmarter — Pure ICE / TURN helpers (SERVER ONLY)
// ============================================================

import crypto from 'crypto';

const EPHEMERAL_TURN_TTL_SECONDS = 3600;

export function parseHostPort(turnUrl: string): { host: string; port: number } | null {
  const trimmed = turnUrl.trim();
  if (!trimmed) return null;
  const isTls = /^turns:/i.test(trimmed);
  const noScheme = trimmed.replace(/^turns?:/i, '').split('?')[0].trim();
  if (!noScheme) return null;

  // Handle IPv6 `[::1]:3478` or `host:port` or bare `host` (default STUN/TURN port)
  if (noScheme.startsWith('[')) {
    const close = noScheme.indexOf(']');
    if (close === -1) return null;
    const host = noScheme.slice(1, close).trim();
    const rest = noScheme.slice(close + 1);
    const port = rest.startsWith(':') ? Number(rest.slice(1)) : isTls ? 5349 : 3478;
    if (!host || !Number.isFinite(port) || port <= 0 || port > 65535) return null;
    return { host, port };
  }

  const lastColon = noScheme.lastIndexOf(':');
  if (lastColon === -1) {
    return { host: noScheme, port: isTls ? 5349 : 3478 };
  }
  const host = noScheme.slice(0, lastColon).trim();
  const port = Number(noScheme.slice(lastColon + 1));
  if (!host || !Number.isFinite(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

export function resolveHealthcheckPort(raw: string | undefined): number {
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 1 && n <= 65535) return Math.round(n);
  return 3478;
}

/** Generate time-limited RFC/coturn HMAC-SHA1 REST TURN credentials. */
export function buildEphemeralTurnCredentials(
  sharedSecret: string,
  ttlSeconds = EPHEMERAL_TURN_TTL_SECONDS,
  nowSec = Math.floor(Date.now() / 1000),
): { username: string; credential: string } {
  const expiry = nowSec + ttlSeconds;
  const username = `${expiry}:ws`;
  const credential = crypto
    .createHmac('sha1', sharedSecret)
    .update(username)
    .digest('base64');
  return { username, credential };
}
