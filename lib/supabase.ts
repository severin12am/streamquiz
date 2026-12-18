// ============================================================
// WhoSmarter — Supabase Client
//
// Uses the singleton pattern so the same client instance is
// reused across the entire app (important for Realtime subs).
//
// TO CONNECT YOUR PROJECT:
//   Copy .env.local.example → .env.local and fill in your
//   NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY
//   from Supabase → Project Settings → API
// ============================================================

import { createClient } from '@supabase/supabase-js';
import type { Game, Player, PlayerRole } from './types';
import { MAX_PLAYERS } from './types';
import { sendTelemetry } from '@/lib/telemetry';

const supabaseUrl  = process.env.NEXT_PUBLIC_SUPABASE_URL  ?? '';
const supabaseKey  = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '';

export const isMisconfigured = !supabaseUrl || !supabaseKey;

if (isMisconfigured && typeof window !== 'undefined') {
  console.warn(
    '[WhoSmarter] Supabase env vars missing. ' +
    'Copy .env.local.example → .env.local and fill in your keys, then restart the dev server.'
  );
}

// Use placeholder values when keys are missing so the module loads without crashing.
// The app renders a setup banner instead of a blank error page.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const supabase = createClient<any>(
  supabaseUrl  || 'https://placeholder.supabase.co',
  supabaseKey  || 'placeholder-key',
  {
    realtime: {
      heartbeatIntervalMs: 5000,
    },
    auth: {
      // Host signs in with Google (host-only auth). Persist the session in
      // localStorage, keep it fresh, and auto-complete the OAuth redirect
      // (?code=...) when Google sends the host back to the app. Guests never
      // sign in — they keep using the anonymous key.
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
      flowType: 'pkce',
    },
  }
);

// -------------------------------------------------------
// SERVER CLOCK SYNC
// All game pacing is driven by `phase_deadline` timestamps. Those are
// written by ONE client and compared by ALL clients. If devices' clocks
// disagree, one client sees deadlines as already-expired or rejects valid
// answers outside the round window.
//
// We sync against our own same-origin GET /api/time (millisecond precision,
// no CORS header stripping, no Supabase auth warnings). Taking the lowest-RTT
// sample over 2 probes yields sub-50ms accuracy.
// -------------------------------------------------------
let serverOffsetMs = 0;
let hasClockSynced = false;

/** Current time in SERVER milliseconds (local clock + measured offset). */
export function serverNow(): number {
  return Date.now() + serverOffsetMs;
}

/** Measure the offset between this device's clock and the server's. */
export async function syncServerClock(): Promise<void> {
  if (typeof window === 'undefined') return;
  try {
    const probes = hasClockSynced ? 1 : 2;
    let bestRtt = Number.POSITIVE_INFINITY;
    let bestOffset: number | null = null;

    for (let i = 0; i < probes; i++) {
      const t0 = Date.now();
      const res = await fetch('/api/time', {
        method: 'GET',
        cache: 'no-store',
        signal: AbortSignal.timeout(4_000),
      });
      const t1 = Date.now();
      if (!res.ok) continue;
      const body = (await res.json().catch(() => null)) as { now?: unknown } | null;
      if (!body || typeof body.now !== 'number' || !Number.isFinite(body.now)) continue;
      const rtt = Math.max(0, t1 - t0);
      const offset = body.now - (t0 + rtt / 2);
      if (rtt < bestRtt) {
        bestRtt = rtt;
        bestOffset = offset;
      }
    }

    if (bestOffset === null) return;
    if (!hasClockSynced) {
      serverOffsetMs = bestOffset;
      hasClockSynced = true;
    } else {
      // Smooth periodic resyncs so minor jitter never jumps a live timer backwards.
      const delta = bestOffset - serverOffsetMs;
      if (Math.abs(delta) > 250) {
        serverOffsetMs += Math.round(delta * 0.5);
      }
    }
  } catch {
    // Network blocked → keep existing offset (0 on initial load).
  }
}

/** Supabase Realtime channel status from `.subscribe((status) => …)`. */
export type RealtimeChannelStatus = string;

// -------------------------------------------------------
// Helper: subscribe to changes on a specific game row
// Returns the channel so the caller can remove it on cleanup
// -------------------------------------------------------
export function subscribeToGame(
  gameId: string,
  onUpdate: (game: Game) => void,
  onStatus?: (status: RealtimeChannelStatus) => void,
) {
  return supabase
    .channel(`game:${gameId}`)
    .on(
      'postgres_changes',
      {
        event: 'UPDATE',
        schema: 'public',
        table: 'games',
        filter: `id=eq.${gameId}`,
      },
      (payload) => onUpdate(payload.new as Game)
    )
    .subscribe((status) => { onStatus?.(status); });
}

// -------------------------------------------------------
// Helper: update the game row (partial update)
// All game state changes go through this single function
// so it's easy to find where mutations happen.
// -------------------------------------------------------
export async function updateGame(gameId: string, patch: Partial<Game>) {
  const { error } = await supabase
    .from('games')
    .update(patch)
    .eq('id', gameId);

  if (error) {
    console.error('[WhoSmarter] updateGame error:', error.message);
    throw error;
  }
}

// -------------------------------------------------------
// Helper: GUARDED update — only applies if the row is still in the
// expected phase. Returns true if THIS call actually changed the row.
//
// This is the heart of the robust state machine: when a timed phase
// ends, BOTH clients may try to advance it. Postgres guarantees only
// the FIRST update (whose `phase = expectedPhase` still matches) takes
// effect; the slower client's update matches zero rows and returns
// false. No double-scoring, no race conditions, no host dependency.
// -------------------------------------------------------
export interface PhaseGuardOptions {
  expectedQuestionIndex?: number;
  expectedDeadline?: string | null;
}

export async function updateGameIfPhase(
  gameId: string,
  expectedPhase: string,
  patch: Partial<Game>,
  guards?: PhaseGuardOptions,
): Promise<boolean> {
  let q = supabase
    .from('games')
    .update(patch)
    .eq('id', gameId)
    .eq('phase', expectedPhase);

  if (typeof guards?.expectedQuestionIndex === 'number') {
    q = q.eq('current_question_index', guards.expectedQuestionIndex);
  }
  if (guards && 'expectedDeadline' in guards) {
    if (guards.expectedDeadline === null) q = q.is('phase_deadline', null);
    else if (typeof guards.expectedDeadline === 'string') {
      q = q.eq('phase_deadline', guards.expectedDeadline);
    }
  }

  const { data, error } = await q.select('id');

  if (error) {
    console.error('[WhoSmarter] updateGameIfPhase error:', error.message);
    // Throw on real DB/network failures so callers know to retry (returning
    // false strictly means another client won the compare-and-swap).
    throw error;
  }
  // data is the array of rows that matched + were updated
  return Array.isArray(data) && data.length > 0;
}

// -------------------------------------------------------
// Helper: GUARDED deadline change — compare-and-swap on phase_deadline.
// Only applies if the row is BOTH in the expected phase AND still has the
// exact deadline we last saw. Used to shrink the countdown the instant the
// first player answers: every client may try, but only the FIRST one (whose
// expected deadline still matches) wins, and a second shrink can't happen
// because the deadline has already changed. Returns true if THIS call won.
// -------------------------------------------------------
export async function updateGameIfDeadline(
  gameId: string,
  expectedPhase: string,
  expectedDeadline: string,
  patch: Partial<Game>
): Promise<boolean> {
  const { data, error } = await supabase
    .from('games')
    .update(patch)
    .eq('id', gameId)
    .eq('phase', expectedPhase)
    .eq('phase_deadline', expectedDeadline)
    .select('id');

  if (error) {
    console.error('[WhoSmarter] updateGameIfDeadline error:', error.message);
    return false;
  }
  return Array.isArray(data) && data.length > 0;
}

// -------------------------------------------------------
// Helper: GUARDED update with extra conditions.
// Like updateGameIfPhase, but also lets you require certain columns
// to currently be NULL (e.g. "only write my pick if I haven't picked
// yet"). Returns true if THIS call changed the row. Used for the MC
// grace window so each player writes their own pick exactly once.
// -------------------------------------------------------
export async function updateGameGuarded(
  gameId: string,
  patch: Partial<Game>,
  guards: { phase?: string; nullColumns?: string[] }
): Promise<boolean> {
  let q = supabase.from('games').update(patch).eq('id', gameId);
  if (guards.phase) q = q.eq('phase', guards.phase);
  for (const col of guards.nullColumns ?? []) q = q.is(col, null);

  const { data, error } = await q.select('id');
  if (error) {
    console.error('[WhoSmarter] updateGameGuarded error:', error.message);
    return false;
  }
  return Array.isArray(data) && data.length > 0;
}

// Explicit columns matching `interface Game` (lib/types.ts) so client reads
// never pull legacy `source_text` or dead 2-player columns over the wire.
const GAME_SELECT_COLUMNS = [
  'id',
  'created_at',
  'topic',
  'difficulty',
  'num_questions',
  'mc_mode',
  'game_mode',
  'answer_seconds',
  'cameras_enabled',
  'is_public',
  'questions',
  'status',
  'current_question_index',
  'phase',
  'phase_deadline',
  'answer_correct',
  'last_points',
  'host_user_id',
].join(',');

// -------------------------------------------------------
// Helper: fetch a single game by ID
// -------------------------------------------------------
export async function fetchGame(gameId: string): Promise<Game | null> {
  const { data, error } = await supabase
    .from('games')
    .select(GAME_SELECT_COLUMNS)
    .eq('id', gameId)
    .single();

  if (error) {
    if (error.code === '42703') {
      const fallback = await supabase
        .from('games')
        .select('*')
        .eq('id', gameId)
        .single();
      if (!fallback.error && fallback.data) {
        const row = { ...(fallback.data as Record<string, unknown>) };
        delete row.source_text;
        return row as unknown as Game;
      }
    }
    console.error('[WhoSmarter] fetchGame error:', error.message);
    return null;
  }
  return data as unknown as Game;
}

// ============================================================
// PLAYERS (multiplayer — up to 6 per game)
// All per-player state lives in its own table so every client only
// writes its OWN row; six people can answer at once with no clobbering.
// ============================================================

// -------------------------------------------------------
// Subscribe to ANY change (insert/update/delete) of the players in a
// game. The callback gets no payload — callers just refetch the full
// list (simple + always-consistent for a handful of rows).
// -------------------------------------------------------
export function subscribeToPlayers(
  gameId: string,
  onChange: () => void,
  onStatus?: (status: RealtimeChannelStatus) => void,
) {
  return supabase
    .channel(`players:${gameId}`)
    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: 'players',
        filter: `game_id=eq.${gameId}`,
      },
      () => onChange()
    )
    .subscribe((status) => { onStatus?.(status); });
}

// -------------------------------------------------------
// Fetch all players in a game, ordered by seat.
// Returns null on network/DB error so callers NEVER confuse a transient outage
// with an empty room (which previously wiped state and scored 0 points).
// -------------------------------------------------------
export async function fetchPlayers(gameId: string): Promise<Player[] | null> {
  const { data, error } = await supabase
    .from('players')
    .select('*')
    .eq('game_id', gameId)
    .order('slot', { ascending: true });

  if (error) {
    console.error('[WhoSmarter] fetchPlayers error:', error.message);
    return null;
  }
  return (data ?? []) as Player[];
}

export interface PlayerUpdateGuards {
  onlyIfMcNull?: boolean;
  onlyIfNotDone?: boolean;
  /** Optional round-start ISO threshold: when paired with onlyIfMcNull /
   *  onlyIfNotDone, also allows overwriting a stale pre-reset row whose
   *  answered_at is null or strictly before this timestamp. */
  roundStartIso?: string;
}

// -------------------------------------------------------
// Update a single player row (partial), with optional atomic CAS guards for
// Hardcore mode so double-taps cannot overwrite a locked pick or voice submit.
// Returns true if a row matched and was updated.
// -------------------------------------------------------
export async function updatePlayer(
  playerId: string,
  patch: Partial<Player>,
  guards?: PlayerUpdateGuards,
): Promise<boolean> {
  let q = supabase.from('players').update(patch).eq('id', playerId);
  if (guards?.onlyIfMcNull) {
    if (guards.roundStartIso) {
      q = q.or(`mc_index.is.null,answered_at.is.null,answered_at.lt.${guards.roundStartIso}`);
    } else {
      q = q.is('mc_index', null);
    }
  }
  if (guards?.onlyIfNotDone) {
    if (guards.roundStartIso) {
      q = q.or(`done.eq.false,answered_at.is.null,answered_at.lt.${guards.roundStartIso}`);
    } else {
      q = q.eq('done', false);
    }
  }

  const { data, error } = await q.select('id');

  if (error) {
    console.error('[WhoSmarter] updatePlayer error:', error.message);
    throw error;
  }
  return Array.isArray(data) && data.length > 0;
}

// -------------------------------------------------------
// Reset every player's PER-ROUND state (called by the one client that
// wins the "advance to next question" guard). Retries once on transient error.
// When `onlyBeforeIso` is given, rows already answered at/after that timestamp
// are preserved so a lagging reset never clobbers a fast Round N+1 answer.
// -------------------------------------------------------
export async function resetPlayersForRound(gameId: string, onlyBeforeIso?: string) {
  const payload = { mc_index: null, transcript: '', correct: null, done: false, answered_at: null };
  const build = () => {
    let q = supabase.from('players').update(payload).eq('game_id', gameId);
    if (onlyBeforeIso) {
      q = q.or(`answered_at.is.null,answered_at.lt.${onlyBeforeIso}`);
    }
    return q;
  };
  const { error } = await build();
  if (error) {
    console.error('[WhoSmarter] resetPlayersForRound error (retrying):', error.message);
    const retry = await build();
    if (retry.error) {
      console.error('[WhoSmarter] resetPlayersForRound retry failed:', retry.error.message);
      throw retry.error;
    }
  }
}

// -------------------------------------------------------
// Reset every player for a brand-new match (scores + votes + round).
// -------------------------------------------------------
export async function resetPlayersForMatch(gameId: string) {
  const { error } = await supabase
    .from('players')
    .update({
      score: 0,
      mc_index: null,
      transcript: '',
      correct: null,
      done: false,
      answered_at: null,
      rematch: false,
    })
    .eq('game_id', gameId);
  if (error) {
    console.error('[WhoSmarter] resetPlayersForMatch error:', error.message);
    throw error;
  }
}

// -------------------------------------------------------
// JOIN a game — claim a seat (or re-attach to an existing one).
//
//   • If this browser (client_id) already has a row → reconnect to it.
//   • Otherwise claim the lowest free slot: the host takes slot 0,
//     guests take 1..5. The UNIQUE(game_id, slot) constraint guarantees
//     two people can't grab the same seat — on a collision we just
//     refetch and retry. Returns null if the game is full.
// -------------------------------------------------------
/** Join result: seat, full lobby, or banned after host kick. */
export type JoinGameResult =
  | { ok: true; player: Player }
  | { ok: false; reason: 'full' | 'banned' | 'error' };

export async function joinGame(
  gameId: string,
  clientId: string,
  name: string,
  asHost: boolean
): Promise<JoinGameResult> {
  // Reconnect path: we already have a seat in this game.
  const { data: existing } = await supabase
    .from('players')
    .select('*')
    .eq('game_id', gameId)
    .eq('client_id', clientId)
    .maybeSingle();

  if (existing) {
    const row = existing as Player;
    if (name && row.name !== name) {
      await supabase.from('players').update({ name }).eq('id', row.id);
      row.name = name;
    }
    return { ok: true, player: row };
  }

  // Claim a fresh seat (retry on a slot collision).
  for (let attempt = 0; attempt < MAX_PLAYERS + 2; attempt++) {
    const players = await fetchPlayers(gameId);
    if (players === null) return { ok: false, reason: 'error' };
    const taken = new Set(players.map((p) => p.slot));

    let slot = -1;
    let role: PlayerRole = 'player';

    if (asHost && !taken.has(0)) {
      slot = 0;
      role = 'host';
    } else {
      for (let s = 1; s < MAX_PLAYERS; s++) {
        if (!taken.has(s)) {
          slot = s;
          break;
        }
      }
    }

    if (slot === -1) return { ok: false, reason: 'full' };

    const { data, error } = await supabase
      .from('players')
      .insert({ game_id: gameId, client_id: clientId, name, role, slot })
      .select('*')
      .single();

    if (!error && data) {
      const seated = data as Player;
      sendTelemetry({
        event: 'player_joined',
        game_ref: gameId,
        platform: 'web',
        status: seated.role === 'host' ? 'host' : 'guest',
        player_count: Math.min(6, Math.max(1, taken.size + 1)),
      });
      return { ok: true, player: seated };
    }

    // Banned by host (trigger players_reject_banned) or other insert failure.
    if (error && /banned_from_game|P0001|banned/i.test(error.message)) {
      return { ok: false, reason: 'banned' };
    }

    // A concurrent tab may have inserted OUR row, or grabbed the slot.
    const { data: mine } = await supabase
      .from('players')
      .select('*')
      .eq('game_id', gameId)
      .eq('client_id', clientId)
      .maybeSingle();
    if (mine) return { ok: true, player: mine as Player };

    // Only retry on unique-constraint slot collision (23505); otherwise surface error.
    if (error && error.code !== '23505') {
      console.error('[WhoSmarter] joinGame insert error:', error.message);
      return { ok: false, reason: 'error' };
    }
  }

  return { ok: false, reason: 'full' };
}
