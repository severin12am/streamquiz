// ============================================================
// API Route: POST /api/kick-player
//
// Host removes a guest: ban client_id for this game + delete players row.
// Service role only. See docs/GLOBAL_ROOMS.md §14.
// ============================================================

import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase-admin';
import { inspectBearerAuth, verifyHostToken } from '@/lib/server-auth';
import { enforce, rateLimitHeaders } from '@/lib/rate-limit';
import { isUuid } from '@/lib/telemetry-shared';

export const dynamic = 'force-dynamic';

const LIMIT = Number(process.env.RL_KICK_LIMIT) || 20;
const WINDOW_MS = Number(process.env.RL_KICK_WINDOW_MS) || 60_000;

export async function POST(req: NextRequest) {
  const rl = enforce(req, { name: 'kick-player', limit: LIMIT, windowMs: WINDOW_MS });
  if (!rl.ok) {
    return NextResponse.json(
      { error: 'Too many requests' },
      { status: 429, headers: rateLimitHeaders(rl) },
    );
  }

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

  const gameId = typeof body.gameId === 'string' ? body.gameId : '';
  const targetPlayerId = typeof body.targetPlayerId === 'string' ? body.targetPlayerId : '';
  const hostClientId = typeof body.hostClientId === 'string' ? body.hostClientId.trim() : '';

  if (!isUuid(gameId) || !isUuid(targetPlayerId)) {
    return NextResponse.json({ error: 'Invalid ids' }, { status: 400, headers: rateLimitHeaders(rl) });
  }
  if (hostClientId.length > 80) {
    return NextResponse.json({ error: 'Invalid hostClientId' }, { status: 400, headers: rateLimitHeaders(rl) });
  }

  try {
    const admin = getSupabaseAdmin();

    const { data: game, error: gErr } = await admin
      .from('games')
      .select('id, host_user_id')
      .eq('id', gameId)
      .maybeSingle();

    if (gErr || !game) {
      return NextResponse.json({ error: 'Game not found' }, { status: 404, headers: rateLimitHeaders(rl) });
    }

    // Scope host lookup strictly to slot 0 so an attacker inserting a bogus
    // second `role='host'` row on slot 1..5 cannot break `.maybeSingle()`.
    const { data: hostRow } = await admin
      .from('players')
      .select('id, client_id, role')
      .eq('game_id', gameId)
      .eq('role', 'host')
      .eq('slot', 0)
      .maybeSingle();

    const hostUserId = (game as { host_user_id?: string | null }).host_user_id ?? null;
    const auth = await inspectBearerAuth(req, admin);

    let authorized = false;
    if (hostUserId) {
      // Web-created game: MUST present a verified Supabase JWT matching
      // `games.host_user_id`. Never trust `hostClientId` alone because every
      // guest in the room receives the host's `client_id` via `players`.
      authorized = auth.status === 'valid' && auth.user.id === hostUserId;
    } else {
      // Anonymous / iOS game (no host_user_id): prefer signed `X-Host-Token`
      // (issued to the creator in POST /api/create-game on iOS >= 1.0.14).
      // Fall back to hostClientId only while REQUIRE_IOS_HOST_TOKEN !== '1'
      // so live iOS 1.0.13 clients keep working during rollout.
      const hostToken = req.headers.get('x-host-token')?.trim() ?? '';
      if (hostToken) {
        authorized = verifyHostToken(gameId, hostToken);
      } else if (process.env.REQUIRE_IOS_HOST_TOKEN?.trim() === '1') {
        authorized = false;
      } else {
        authorized = Boolean(
          hostClientId &&
            hostRow &&
            (hostRow as { client_id: string }).client_id === hostClientId &&
            (hostRow as { role: string }).role === 'host',
        );
      }
    }

    if (!authorized) {
      return NextResponse.json({ error: 'Not allowed' }, { status: 403, headers: rateLimitHeaders(rl) });
    }

    const { data: target, error: tErr } = await admin
      .from('players')
      .select('id, game_id, client_id, role')
      .eq('id', targetPlayerId)
      .eq('game_id', gameId)
      .maybeSingle();

    if (tErr || !target) {
      return NextResponse.json({ error: 'Player not found' }, { status: 404, headers: rateLimitHeaders(rl) });
    }

    if ((target as { role: string }).role === 'host') {
      return NextResponse.json({ error: 'Cannot kick the host' }, { status: 400, headers: rateLimitHeaders(rl) });
    }

    const targetClientId = (target as { client_id: string }).client_id;
    const hostPlayerId = hostRow ? (hostRow as { id: string }).id : null;

    const { error: banErr } = await admin.from('game_bans').upsert(
      {
        game_id: gameId,
        client_id: targetClientId,
        banned_by_player_id: hostPlayerId,
      },
      { onConflict: 'game_id,client_id' },
    );
    if (banErr) throw new Error(banErr.message);

    const { error: delErr } = await admin
      .from('players')
      .delete()
      .eq('id', targetPlayerId)
      .eq('game_id', gameId);

    if (delErr) throw new Error(delErr.message);

    return NextResponse.json({ ok: true }, { headers: rateLimitHeaders(rl) });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    console.error('[kick-player]', message);
    return NextResponse.json(
      { error: 'Failed to remove player' },
      { status: 500, headers: rateLimitHeaders(rl) },
    );
  }
}
