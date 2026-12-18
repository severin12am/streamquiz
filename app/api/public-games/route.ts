// ============================================================
// API Route: GET /api/public-games
//
// Lists discoverable waiting lobbies (is_public + status=waiting).
// Never returns questions or host_user_id. Service role only.
// ============================================================

import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase-admin';
import { enforce, rateLimitHeaders } from '@/lib/rate-limit';
import { isGeographyTopic } from '@/lib/geography/types';
import { MAX_PLAYERS } from '@/lib/types';

export const dynamic = 'force-dynamic';

const LIMIT = Number(process.env.RL_PUBLIC_GAMES_LIMIT) || 30;
const WINDOW_MS = Number(process.env.RL_PUBLIC_GAMES_WINDOW_MS) || 60_000;
const STALE_MINUTES = 15;
const LIST_LIMIT = 30;
const FETCH_LIMIT = 100;
const EMPTY_GHOST_GRACE_MS = 2 * 60_000;

export type PublicGameSummary = {
  id: string;
  topic: string;
  difficulty: string;
  num_questions: number;
  mc_mode: boolean;
  game_mode: string;
  created_at: string;
  player_count: number;
  max_players: number;
};

export async function GET(req: NextRequest) {
  const rl = enforce(req, { name: 'public-games', limit: LIMIT, windowMs: WINDOW_MS });
  if (!rl.ok) {
    return NextResponse.json(
      { error: 'Too many requests' },
      { status: 429, headers: rateLimitHeaders(rl) },
    );
  }

  try {
    const admin = getSupabaseAdmin();
    const cutoff = new Date(Date.now() - STALE_MINUTES * 60 * 1000).toISOString();

    const { data: games, error } = await admin
      .from('games')
      .select('id, topic, difficulty, num_questions, mc_mode, game_mode, created_at, is_public, status')
      .eq('is_public', true)
      .eq('status', 'waiting')
      .gt('created_at', cutoff)
      .order('created_at', { ascending: false })
      .limit(FETCH_LIMIT);

    if (error) throw new Error(error.message);

    const rows = (games ?? []) as Array<{
      id: string;
      topic: string;
      difficulty: string;
      num_questions: number;
      mc_mode: boolean;
      game_mode: string;
      created_at: string;
    }>;

    if (rows.length === 0) {
      return NextResponse.json({ games: [] as PublicGameSummary[] }, { headers: rateLimitHeaders(rl) });
    }

    const ids = rows.map((g) => g.id);
    const { data: playerRows, error: pErr } = await admin
      .from('players')
      .select('game_id')
      .in('game_id', ids);

    if (pErr) throw new Error(pErr.message);

    const counts = new Map<string, number>();
    for (const p of playerRows ?? []) {
      const gid = (p as { game_id: string }).game_id;
      counts.set(gid, (counts.get(gid) ?? 0) + 1);
    }

    const clientPlatform = req.headers.get('x-whosmarter-client')?.trim().toLowerCase();
    const hideGeography =
      clientPlatform === 'ios' &&
      req.headers.get('x-whosmarter-supports-geo')?.trim() !== '1';

    const now = Date.now();
    const list: PublicGameSummary[] = rows
      .map((g) => {
        const player_count = counts.get(g.id) ?? 0;
        return {
          id: g.id,
          topic: g.topic,
          difficulty: g.difficulty,
          num_questions: g.num_questions,
          mc_mode: g.mc_mode,
          game_mode: g.game_mode,
          created_at: g.created_at,
          player_count,
          max_players: MAX_PLAYERS,
        };
      })
      .filter((g) => {
        if (hideGeography && isGeographyTopic(g.topic)) return false;
        if (g.player_count >= MAX_PLAYERS) return false;
        // Hide abandoned 0-player ghost lobbies after 2 minutes.
        if (g.player_count === 0) {
          const ageMs = now - new Date(g.created_at).getTime();
          if (Number.isFinite(ageMs) && ageMs > EMPTY_GHOST_GRACE_MS) return false;
        }
        return true;
      })
      .slice(0, LIST_LIMIT);

    return NextResponse.json({ games: list }, { headers: rateLimitHeaders(rl) });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    console.error('[public-games]', message);
    return NextResponse.json(
      { error: 'Failed to list open games' },
      { status: 500, headers: rateLimitHeaders(rl) },
    );
  }
}
