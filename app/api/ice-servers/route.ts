// ============================================================
// API Route: GET /api/ice-servers
//
// Returns the list of ICE servers (STUN + TURN) every client (web, iOS,
// native Swift) uses to connect cameras/audio. Computed on the server so
// TURN credentials are never baked into a client bundle, and so we can
// decide the relay strategy centrally without shipping a new app build.
//
// RELAY STRATEGY (cost control):
//   Direct peer-to-peer is always preferred automatically by WebRTC (host/
//   srflx candidates outrank relay), so STUN is always included. When a
//   relay IS needed (common on iPhone/cellular/VPN behind carrier-grade NAT)
//   we want it to go through OUR self-hosted coturn VPS (flat monthly cost,
//   not metered), and we want Metered.ca used ONLY as an emergency backup if
//   our coturn box is down.
//
//   IMPORTANT: WebRTC does NOT treat the iceServers array as an ordered
//   fallback list — if we returned BOTH coturn and Metered, both relays would
//   compete on every call and Metered would silently relay (and bill) some of
//   them even while coturn is healthy. To make Metered a TRUE backup, we
//   health-check coturn HERE and return Metered only when coturn is
//   unreachable. The client fetches this route fresh per connection
//   (cache: 'no-store'), so the decision is always current.
//
// ---- ENV VARS (Netlify → Site configuration → Environment variables) ----
//   Our coturn (primary relay):
//     TURN_URLS        = turn:<turn-host>:3478?transport=udp,turn:<turn-host>:3478?transport=tcp
//     Option A (recommended — ephemeral HMAC credentials via coturn `use-auth-secret`):
//       TURN_SHARED_SECRET = <static-auth-secret from turnserver.conf>
//     Option B (legacy static credentials):
//       TURN_USERNAME    = <username>
//       TURN_CREDENTIAL  = <password matching coturn user= line on VPS>
//   Optional health-check override (else parsed from first TURN_URLS entry):
//     TURN_HEALTHCHECK_HOST = <turn-host>
//     TURN_HEALTHCHECK_PORT = 3478
//   Metered (emergency fallback only — keep configured):
//     METERED_DOMAIN   = <subdomain>.metered.live
//     METERED_API_KEY  = <api key>
// ============================================================

import { after, NextRequest, NextResponse } from 'next/server';
import net from 'net';
import { enforce, rateLimitHeaders } from '@/lib/rate-limit';
import {
  buildEphemeralTurnCredentials,
  parseHostPort,
  resolveHealthcheckPort,
} from '@/lib/ice-utils';
import { insertTelemetryEvent } from '@/lib/telemetry-server';
import { platformFromClientHeader, type RelayPool } from '@/lib/telemetry-shared';

// net.connect needs the Node.js runtime (not Edge), and the relay decision
// must never be cached by CDN/browser.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const LIMIT = Number(process.env.RL_ICE_SERVERS_LIMIT) || 60;
const WINDOW_MS = Number(process.env.RL_ICE_SERVERS_WINDOW_MS) || 60_000;
const HEALTHCHECK_CACHE_TTL_MS = 15_000;

const STUN = { urls: 'stun:stun.l.google.com:19302' };

const FALLBACK_ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

function tcpReachable(host: string, port: number, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

// Single-flight 15s health-check cache to prevent TCP probe amplification on bursts.
let healthCache: { key: string; ok: boolean; expiresAt: number } | null = null;
let inflightProbe: { key: string; promise: Promise<boolean> } | null = null;

async function isCoturnReachable(host: string, port: number): Promise<boolean> {
  const key = `${host}:${port}`;
  const now = Date.now();
  if (healthCache && healthCache.key === key && healthCache.expiresAt > now) {
    return healthCache.ok;
  }
  if (inflightProbe && inflightProbe.key === key) {
    return inflightProbe.promise;
  }
  const promise = tcpReachable(host, port).then((ok) => {
    healthCache = { key, ok, expiresAt: Date.now() + HEALTHCHECK_CACHE_TTL_MS };
    if (inflightProbe?.key === key) inflightProbe = null;
    return ok;
  });
  inflightProbe = { key, promise };
  return promise;
}

async function getMeteredIceServers(): Promise<unknown[] | null> {
  const meteredKey = process.env.METERED_API_KEY?.trim();
  const meteredDomain = process.env.METERED_DOMAIN?.trim();
  if (!meteredKey || !meteredDomain) return null;
  try {
    const res = await fetch(
      `https://${meteredDomain}/api/v1/turn/credentials?apiKey=${encodeURIComponent(meteredKey)}`,
      { cache: 'no-store', signal: AbortSignal.timeout(5_000) },
    );
    if (res.ok) {
      const iceServers = await res.json();
      if (Array.isArray(iceServers) && iceServers.length > 0) return iceServers;
    }
    console.error('[ice-servers] Metered returned unexpected response');
  } catch (err) {
    console.error('[ice-servers] Metered fetch failed:', err);
  }
  return null;
}

/** Always record Metered fallback; sample healthy coturn/stun (~15%) to limit volume. */
function noteIcePool(req: NextRequest, relay_pool: RelayPool) {
  if (relay_pool !== 'metered' && Math.random() > 0.15) return;
  const platform = platformFromClientHeader(req.headers.get('x-whosmarter-client'));
  after(() =>
    insertTelemetryEvent({
      event: 'ice_config_served',
      platform,
      relay_provider: relay_pool,
      meta: { relay_pool },
    }),
  );
}

export async function GET(req: NextRequest) {
  const rl = enforce(req, { name: 'ice-servers', limit: LIMIT, windowMs: WINDOW_MS });
  if (!rl.ok) {
    return NextResponse.json(
      { error: 'Too many requests' },
      { status: 429, headers: rateLimitHeaders(rl) },
    );
  }

  const headers = { ...rateLimitHeaders(rl), 'Cache-Control': 'no-store' };
  const turnUrls = process.env.TURN_URLS?.trim();
  const turnSharedSecret = process.env.TURN_SHARED_SECRET?.trim();
  const turnUser = process.env.TURN_USERNAME?.trim();
  const turnCred = process.env.TURN_CREDENTIAL?.trim();
  const coturnConfigured = Boolean(turnUrls && (turnSharedSecret || (turnUser && turnCred)));

  if (coturnConfigured) {
    const urls = turnUrls!
      .split(',')
      .map((u) => u.trim())
      .filter(Boolean);

    const creds = turnSharedSecret
      ? buildEphemeralTurnCredentials(turnSharedSecret)
      : { username: turnUser!, credential: turnCred! };
    const coturn = { urls, ...creds };

    const healthHost = process.env.TURN_HEALTHCHECK_HOST?.trim();
    const probe = healthHost
      ? {
          host: healthHost,
          port: resolveHealthcheckPort(process.env.TURN_HEALTHCHECK_PORT),
        }
      : parseHostPort(urls[0] ?? '');

    const coturnUp = probe ? await isCoturnReachable(probe.host, probe.port) : true;

    if (coturnUp) {
      noteIcePool(req, 'coturn');
      return NextResponse.json({ iceServers: [STUN, coturn] }, { headers });
    }

    console.warn('[ice-servers] coturn unreachable — falling back to Metered');
    const metered = await getMeteredIceServers();
    if (metered) {
      noteIcePool(req, 'metered');
      return NextResponse.json({ iceServers: [STUN, ...metered] }, { headers });
    }
    noteIcePool(req, 'coturn');
    return NextResponse.json({ iceServers: [STUN, coturn] }, { headers });
  }

  const metered = await getMeteredIceServers();
  if (metered) {
    noteIcePool(req, 'metered');
    return NextResponse.json({ iceServers: [STUN, ...metered] }, { headers });
  }
  noteIcePool(req, 'stun_only');
  return NextResponse.json({ iceServers: FALLBACK_ICE_SERVERS }, { headers });
}
