'use client';
// ============================================================
// useGameState — Master hook for all game state logic (MULTIPLAYER)
//
// ARCHITECTURE (robust, host-disconnect tolerant):
//   • SHARED state (the question, phase, deadline) lives in ONE games
//     row. PER-PLAYER state (pick, transcript, score, done) lives in the
//     `players` table — one row each — so up to SIX people can answer at
//     the exact same time without clobbering each other.
//   • Every TIMED phase stores a `phase_deadline` timestamp. EVERY client
//     runs a local ticker; when a deadline passes, ANY client tries to
//     advance the phase with a GUARDED update (updateGameIfPhase).
//     Postgres guarantees only the FIRST one wins → no races, and the
//     game keeps going even if the host disconnects.
//
// GAME MODES (set at creation):
//   • 'regular' (default): round opens immediately. The timer is fixed
//     (ANSWER_TIME_SECONDS) and NEVER shrinks when someone answers. In MC
//     you may CHANGE your pick until the timer ends. EVERY correct answer
//     scores +1. Round ends early only when EVERYONE has answered.
//   • 'hardcore': round opens immediately. Your answer LOCKS the instant you
//     submit (no changing; voice is one-shot, a wrong answer earns nothing).
//     ONLY the FIRST correct answer scores. "First" is decided by a
//     server-synced timestamp (answered_at) stamped the moment a player
//     commits — so a faster connection barely affects who wins.
//   • 'think'/'classic' (legacy): kept working for old game rows. 'think'
//     starts LOCKED for THINK_TIME_SECONDS; both legacy modes shrink the
//     timer to FIRST_ANSWER_GRACE_SECONDS once the first player answers.
//
// ROUND FLOW (voice — no buzzer):  [thinking →] answering → checking → result → next
//   Every player talks into their OWN row; each answer is judged
//   independently. In 'regular' everyone who's right scores; in 'hardcore'
//   only the earliest correct answer (by answered_at) scores.
//
// ROUND FLOW (multiple choice):    [thinking →] question → result → next
//   Everyone has the same answer window. The round resolves when the timer
//   ends OR when every player has answered (early advance).
//
// SCORING: each correct answer = 1 point ('regular'); first correct = 1 point
//   ('hardcore').
// ============================================================

import { useEffect, useState, useRef, useCallback } from 'react';
import {
  supabase, subscribeToGame, subscribeToPlayers, updateGame, updateGameIfPhase,
  updateGameIfDeadline,
  fetchGame, fetchPlayers, updatePlayer, joinGame,
  resetPlayersForRound, resetPlayersForMatch, serverNow, syncServerClock,
} from '@/lib/supabase';
import { isMcAnswerCorrect } from '@/lib/mc-utils';
import { getSavedName } from '@/lib/client-id';
import type { Game, Player, Question } from '@/lib/types';

// -------------------------------------------------------
// TIMING SETTINGS — change these to adjust game pacing (seconds)
// -------------------------------------------------------
const THINK_TIME_SECONDS    = 5;    // (legacy think mode) locked countdown before answering
const DEFAULT_ANSWER_SECONDS = 20;  // default MC / voice answer window
const MIN_ANSWER_SECONDS     = 5;
const MAX_ANSWER_SECONDS     = 30;
/** @deprecated use answerSeconds(game) — kept for export / legacy callers */
const QUESTION_TIME_SECONDS = DEFAULT_ANSWER_SECONDS;
const VOICE_ANSWER_SECONDS  = DEFAULT_ANSWER_SECONDS;
const RESULT_TIME_SECONDS   = 5;    // how long the result screen shows
const CHECK_TIMEOUT_SECONDS = 15;   // safety: max time to wait for AI judging
// (LEGACY 'classic'/'think' only) The moment the FIRST player locks in an
// answer, everyone else gets only this many seconds left to respond. The new
// 'regular'/'hardcore' modes never shrink the timer.
const FIRST_ANSWER_GRACE_SECONDS = 4;

/** Host-configured answer window (5–30s), falling back to 20 for legacy rows. */
function answerSeconds(game: Game | null | undefined): number {
  const n = game?.answer_seconds;
  if (typeof n === 'number' && Number.isFinite(n)) {
    return Math.min(MAX_ANSWER_SECONDS, Math.max(MIN_ANSWER_SECONDS, Math.round(n)));
  }
  return DEFAULT_ANSWER_SECONDS;
}

/** True when this round should use MC UI/scoring (global MC or per-question force). */
function questionUsesMc(game: Game | null, questionIndex?: number): boolean {
  if (!game) return false;
  if (game.mc_mode) return true;
  const idx = questionIndex ?? game.current_question_index;
  const q: Question | undefined = game.questions?.[idx];
  return Boolean(q?.force_mc);
}

// Modes where the timer shrinks to FIRST_ANSWER_GRACE_SECONDS once the first
// player answers. The new modes ('regular'/'hardcore') keep the full timer.
function shrinksOnFirstAnswer(game: Game | null): boolean {
  return game?.game_mode === 'classic' || game?.game_mode === 'think';
}

// Server-time milliseconds a player committed their answer (for ordering in
// 'hardcore'); players who never answered sort last.
function answeredMs(p: Player): number {
  return p.answered_at ? new Date(p.answered_at).getTime() : Number.POSITIVE_INFINITY;
}

/** Deterministic tie-break hash (FNV-1a) so exact timestamp ties do not always favor slot 0 (Host). */
function tieBreakHash(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function compareHardcoreOrder(
  aId: string,
  aMs: number,
  bId: string,
  bMs: number,
  roundSeed: string,
): number {
  const aFinite = Number.isFinite(aMs);
  const bFinite = Number.isFinite(bMs);
  if (aFinite && bFinite && aMs !== bMs) return aMs - bMs;
  if (aFinite !== bFinite) return aFinite ? -1 : 1;
  return tieBreakHash(`${roundSeed}:${aId}`) - tieBreakHash(`${roundSeed}:${bId}`);
}

// -------------------------------------------------------
// NETWORK RESILIENCE SETTINGS
// -------------------------------------------------------
const POLL_INTERVAL_HEALTHY_MS   = 12000; // always-on safety net when Realtime works
const POLL_INTERVAL_UNHEALTHY_MS = 2500;  // faster catch-up when Realtime is down/blocked
const REALTIME_CONNECT_GRACE_MS  = 5000;  // treat stuck "connecting" as unhealthy after this
const TICK_INTERVAL_MS           = 100;   // how often we check deadlines / update the timer
const MAX_INIT_ATTEMPTS          = 5;     // retries for the very first load
const INIT_RETRY_DELAY_MS        = 1200;  // wait between initial-load retries

type ChannelHealth = 'connecting' | 'healthy' | 'unhealthy';

function channelHealthFromStatus(status: string): ChannelHealth {
  if (status === 'SUBSCRIBED') return 'healthy';
  if (status === 'CLOSED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
    return 'unhealthy';
  }
  return 'connecting';
}

// Merge a Realtime UPDATE payload onto the previous game row, preserving
// the `questions` array when the payload omits it.
//
// WHY: `questions` is a large jsonb, so Postgres stores it out-of-line
// (TOAST). Supabase Realtime `postgres_changes` does NOT include unchanged
// TOASTed columns in the UPDATE payload — so every phase transition (which
// only writes small columns like `phase`/`phase_deadline`) arrives with
// `questions` missing/null. Blindly `setGame(payload.new)` would then wipe
// the questions and crash the render (`game.questions[idx]` → undefined).
// Questions never legitimately become empty mid-game, so keeping the prior
// value is always correct; all other columns are scalars that are always
// present in the payload (including intentional nulls), so we take those.
function mergeGameUpdate(prev: Game | null, updated: Game): Game {
  const incomingQuestions = updated.questions;
  const hasQuestions = Array.isArray(incomingQuestions) && incomingQuestions.length > 0;
  const next = hasQuestions || !prev ? updated : { ...updated, questions: prev.questions };
  // Never keep PDF source text in client state (realtime may include it).
  if (next && typeof next === 'object' && 'source_text' in next) {
    delete (next as { source_text?: unknown }).source_text;
  }
  return next;
}

// Helper: an ISO timestamp `seconds` from now (server time).
function deadlineIn(seconds: number): string {
  return new Date(serverNow() + seconds * 1000).toISOString();
}

function secondsUntil(iso: string | null): number {
  if (!iso) return 0;
  return Math.max(0, Math.ceil((new Date(iso).getTime() - serverNow()) / 1000));
}

function msUntil(iso: string | null): number {
  if (!iso) return 0;
  return Math.max(0, new Date(iso).getTime() - serverNow());
}

function phaseTotalSeconds(game: Game | null): number {
  if (!game) return DEFAULT_ANSWER_SECONDS;
  switch (game.phase) {
    case 'thinking':  return THINK_TIME_SECONDS;
    case 'question':  return answerSeconds(game);
    case 'answering': return answerSeconds(game);
    case 'result':    return RESULT_TIME_SECONDS;
    default:          return answerSeconds(game);
  }
}

// Where a fresh round begins. Legacy THINK mode starts LOCKED; every other
// mode ('regular'/'hardcore'/'classic') jumps straight into answering.
function roundStartPatch(game: Game | null, questionIndex?: number): Partial<Game> {
  const mode = game?.game_mode ?? 'regular';
  if (mode === 'think') {
    return { phase: 'thinking', phase_deadline: deadlineIn(THINK_TIME_SECONDS) };
  }
  const secs = answerSeconds(game);
  return questionUsesMc(game, questionIndex)
    ? { phase: 'question',  phase_deadline: deadlineIn(secs) }
    : { phase: 'answering', phase_deadline: deadlineIn(secs) };
}

// Where to go when the think lock lifts (depends on the answer style).
function afterThinkPatch(game: Game | null): Partial<Game> {
  const secs = answerSeconds(game);
  return questionUsesMc(game)
    ? { phase: 'question',  phase_deadline: deadlineIn(secs) }
    : { phase: 'answering', phase_deadline: deadlineIn(secs) };
}

// True if a player has supplied an answer this round (MC or voice).
function hasAnswered(p: Player, mcMode: boolean): boolean {
  return mcMode ? p.mc_index !== null : p.done;
}

/**
 * True when the player's commit belongs to the CURRENT answer window.
 * Leftover mc_index/done from the previous round (cleared a beat after the
 * next question opens) must NOT count — otherwise early-advance auto-resolves
 * the new question using stale picks. We require answered_at to fall inside
 * the window that ends at `phase_deadline`.
 */
function answerBelongsToRound(
  p: Player,
  mcMode: boolean,
  deadline: string | null,
  phaseDurationSec: number,
  roundStartMs?: number | null,
): boolean {
  if (!hasAnswered(p, mcMode)) return false;
  if (!deadline || !p.answered_at) return false;
  const end = new Date(deadline).getTime();
  const computedStart = end - phaseDurationSec * 1000;
  // In legacy modes where the deadline shrinks after the first answer, keep
  // `start` anchored to the original round opening time so Round N-1 picks
  // cannot bleed into Round N.
  const start =
    typeof roundStartMs === 'number' && Number.isFinite(roundStartMs)
      ? Math.max(roundStartMs, computedStart)
      : computedStart;
  const at = new Date(p.answered_at).getTime();
  // 2s slack each side for clock skew / shrink races.
  return at >= start - 2000 && at <= end + 2000;
}

/** Cleared per-round fields — shared by optimistic UI reset. */
function withClearedRound(p: Player): Player {
  if (
    p.mc_index === null &&
    p.transcript === '' &&
    p.correct === null &&
    !p.done &&
    p.answered_at === null
  ) {
    return p;
  }
  return {
    ...p,
    mc_index: null,
    transcript: '',
    correct: null,
    done: false,
    answered_at: null,
  };
}

// -------------------------------------------------------
// Hook return type
// -------------------------------------------------------
export interface UseGameStateReturn {
  game: Game | null;
  players: Player[];
  me: Player | null;
  loading: boolean;
  error: string | null;
  timeLeft: number;
  timeLeftMs: number;
  timerTotal: number;

  // Actions
  join: (name: string, asHost: boolean) => Promise<Player | null>;
  /** True after this client lost its seat and cannot rejoin (host kick). */
  removed: boolean;
  submitMCAnswer: (optionIndex: number) => Promise<void>;
  startGame: () => Promise<void>;
  updateTranscript: (text: string) => Promise<void>;
  finishAnswer: (finalText?: string, opts?: { allowChecking?: boolean }) => Promise<void>;
  rematch: (newQuestions?: Question[]) => Promise<void>;
  voteRematch: () => Promise<void>;
}

export function useGameState(gameId: string, clientId: string): UseGameStateReturn {
  const [game, setGame]       = useState<Game | null>(null);
  const [players, setPlayers] = useState<Player[]>([]);
  const [removed, setRemoved] = useState(false);
  const hadSeatRef = useRef(false);
  const [loading, setLoading] = useState(true);
  const [error, setError]     = useState<string | null>(null);
  const [timeLeft, setTimeLeft] = useState(DEFAULT_ANSWER_SECONDS);
  const [timeLeftMs, setTimeLeftMs] = useState(DEFAULT_ANSWER_SECONDS * 1000);

  const gameRef            = useRef<Game | null>(null);
  const playersRef         = useRef<Player[]>([]);
  const removedRef         = useRef(false);
  const judgingRef         = useRef(false);
  const actedDeadline      = useRef<string | null>(null);
  const earlyDoneRef       = useRef<string | null>(null);
  const shrunkDeadline     = useRef<string | null>(null);
  // Keyed by round index (not deadline) so legacy deadline shrinks don't break
  // early-advance, and fast <100ms answers never block arming.
  const roundReadyRef      = useRef<number | null>(null);
  const roundStartMsRef    = useRef<{ qIdx: number; startMs: number } | null>(null);
  const lockedMcRoundRef   = useRef<string | null>(null);
  const lockedVoiceRoundRef = useRef<string | null>(null);
  const mcPickChainRef     = useRef<Promise<void>>(Promise.resolve());
  const voiceWriteChainRef = useRef<Promise<void>>(Promise.resolve());
  const pendingMcWritesRef = useRef(0);
  const pendingVoiceWritesRef = useRef(0);

  const me = players.find((p) => p.client_id === clientId) ?? null;

  useEffect(() => { removedRef.current = removed; }, [removed]);

  // Track whether we ever held a seat; if it vanishes, try rejoin once → ban = removed.
  useEffect(() => {
    if (me) {
      hadSeatRef.current = true;
      return;
    }
    if (!hadSeatRef.current || !clientId || !gameId || removed) return;

    let cancelled = false;
    (async () => {
      const result = await joinGame(gameId, clientId, getSavedName() || 'Player', false);
      if (cancelled) return;
      if (result.ok) {
        const list = await fetchPlayers(gameId);
        if (!cancelled && list !== null) setPlayers(list);
        return;
      }
      if (result.reason === 'banned') setRemoved(true);
    })();

    return () => { cancelled = true; };
  }, [me, clientId, gameId, removed]);

  useEffect(() => { gameRef.current = game; }, [game]);
  useEffect(() => { playersRef.current = players; }, [players]);

  // -------------------------------------------------------
  // STALE-PICK GUARD: when a new round opens we bump
  // `current_question_index` in the games row and clear every player's
  // per-round state (mc_index, transcript, …) in a SEPARATE write — so they
  // arrive as two independent realtime events. Optimistically clear local
  // per-round fields on question change; authoritative DB reset confirms.
  // -------------------------------------------------------
  const lastRoundIndexRef = useRef<number | null>(null);
  const currentQuestionIndex = game?.current_question_index ?? null;
  useEffect(() => {
    if (currentQuestionIndex === null) return;
    if (lastRoundIndexRef.current === null) {
      lastRoundIndexRef.current = currentQuestionIndex;
      return;
    }
    if (currentQuestionIndex !== lastRoundIndexRef.current) {
      lastRoundIndexRef.current = currentQuestionIndex;
      roundReadyRef.current = null;
      roundStartMsRef.current = null;
      lockedMcRoundRef.current = null;
      lockedVoiceRoundRef.current = null;
      const cleared = playersRef.current.map(withClearedRound);
      playersRef.current = cleared;
      setPlayers(cleared);
    }
  }, [currentQuestionIndex]);

  // Clear one-shot Hardcore/Voice locks when a round finishes or a rematch
  // returns to the lobby, so Q0 on a rematch is never blocked by Match 1.
  const currentPhase = game?.phase ?? null;
  useEffect(() => {
    if (currentPhase === 'waiting' || currentPhase === 'result' || currentPhase === 'ended') {
      lockedMcRoundRef.current = null;
      lockedVoiceRoundRef.current = null;
    }
  }, [currentPhase]);

  // =======================================================
  // 1. Initial load + realtime subscriptions + tiered polling
  // =======================================================
  useEffect(() => {
    let cancelled = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let pollIntervalMs = POLL_INTERVAL_HEALTHY_MS;
    let connectGraceDone = false;

    // Reset per-game refs when navigating between /game/[id] routes without reload.
    hadSeatRef.current = false;
    judgingRef.current = false;
    actedDeadline.current = null;
    earlyDoneRef.current = null;
    shrunkDeadline.current = null;
    roundReadyRef.current = null;
    roundStartMsRef.current = null;
    lastRoundIndexRef.current = null;
    lockedMcRoundRef.current = null;
    lockedVoiceRoundRef.current = null;

    let gameHealth: ChannelHealth = 'connecting';
    let playersHealth: ChannelHealth = 'connecting';

    void syncServerClock();
    const clockTimer = setInterval(() => { void syncServerClock(); }, 30000);

    const refreshPlayers = async () => {
      const list = await fetchPlayers(gameId);
      // Keep last known roster on transient network error (list === null).
      if (!cancelled && list !== null) setPlayers(list);
    };

    const syncFromServer = async () => {
      const data = await fetchGame(gameId);
      if (!cancelled && data) {
        setGame(data);
        setError(null);
      }
      await refreshPlayers();
    };

    const stopPolling = () => {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    };

    const desiredPollIntervalMs = (): number => {
      const anyUnhealthy = gameHealth === 'unhealthy' || playersHealth === 'unhealthy';
      const connectTimedOut =
        connectGraceDone &&
        (gameHealth === 'connecting' || playersHealth === 'connecting');
      return (anyUnhealthy || connectTimedOut)
        ? POLL_INTERVAL_UNHEALTHY_MS
        : POLL_INTERVAL_HEALTHY_MS;
    };

    const applyPollInterval = (immediateSync = false) => {
      if (cancelled) return;

      const next = desiredPollIntervalMs();
      if (pollTimer && next === pollIntervalMs) return;

      pollIntervalMs = next;
      stopPolling();
      if (immediateSync) void syncFromServer();
      pollTimer = setInterval(() => { void syncFromServer(); }, pollIntervalMs);
    };

    const connectGraceTimer = setTimeout(() => {
      connectGraceDone = true;
      applyPollInterval(true);
    }, REALTIME_CONNECT_GRACE_MS);

    async function tryInitialLoad(attempt = 0) {
      const data = await fetchGame(gameId);
      if (cancelled) return;
      if (data) {
        setGame(data);
        setError(null);
        setLoading(false);
        refreshPlayers();
      } else if (attempt < MAX_INIT_ATTEMPTS) {
        setTimeout(() => tryInitialLoad(attempt + 1), INIT_RETRY_DELAY_MS);
      } else {
        setError(
          "Couldn't load the game. Check the link is correct. " +
          'If your region blocks Supabase, connect to a VPN and reload.'
        );
        setLoading(false);
      }
    }
    tryInitialLoad();
    applyPollInterval();

    const gameChannel = subscribeToGame(
      gameId,
      (updated) => {
        if (!cancelled) setGame((prev) => mergeGameUpdate(prev, updated));
      },
      (status) => {
        gameHealth = channelHealthFromStatus(status);
        applyPollInterval(true);
      },
    );
    const playersChannel = subscribeToPlayers(
      gameId,
      () => { refreshPlayers(); },
      (status) => {
        playersHealth = channelHealthFromStatus(status);
        applyPollInterval(true);
      },
    );

    return () => {
      cancelled = true;
      clearTimeout(connectGraceTimer);
      stopPolling();
      clearInterval(clockTimer);
      supabase.removeChannel(gameChannel);
      supabase.removeChannel(playersChannel);
    };
  }, [gameId]);

  // =======================================================
  // 2. JUDGE A VOICE ROUND — judges EVERY player's spoken answer
  //    independently and scores each correct one (+1). Runs on the ONE
  //    client that won the answering→checking guard. Guarded on
  //    (phase='checking', current_question_index, phase_deadline).
  // =======================================================
  const runVoiceCheck = useCallback(async () => {
    if (judgingRef.current) return;
    judgingRef.current = true;
    try {
      // Short grace window so peers whose answering phase just timed out can
      // flush their final auto-submit transcript to Supabase before judging.
      await new Promise((r) => setTimeout(r, 450));
      // Ensure any local in-flight voice submission has committed before fetchPlayers.
      await voiceWriteChainRef.current.catch(() => {});

      const g = (await fetchGame(gameId)) ?? gameRef.current;
      if (!g || g.phase !== 'checking') return;
      const roster = await fetchPlayers(gameId);
      if (roster === null) {
        throw new Error('Failed to fetch players for voice check');
      }
      const qIdx = g.current_question_index;
      const expectedDeadline = g.phase_deadline;
      const question = g.questions[qIdx];

      const judge = async (transcript: string): Promise<boolean> => {
        if (!transcript || !transcript.trim()) return false;
        try {
          const res = await fetch('/api/check-answer', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(10_000),
            body: JSON.stringify({
              question:         question?.question,
              correct_answer:   question?.correct_answer,
              accepted_answers: question?.accepted_answers,
              transcript,
            }),
          });
          if (!res.ok) return false;
          const data = await res.json();
          return !!data.correct;
        } catch {
          return false; // keep the game moving
        }
      };

      const results = await Promise.all(
        roster.map(async (p) => ({
          id: p.id,
          score: p.score,
          answeredAt: answeredMs(p),
          correct: await judge(p.transcript),
        }))
      );
      const anyCorrect = results.some((r) => r.correct);

      // HARDCORE: only the EARLIEST correct answer (by server-stamped
      // answered_at, fair hash tie-break) scores. REGULAR/legacy: all score.
      const roundSeed = `${gameId}:${qIdx}`;
      const winnerId =
        g.game_mode === 'hardcore'
          ? results
              .filter((r) => r.correct)
              .sort((a, b) => compareHardcoreOrder(a.id, a.answeredAt, b.id, b.answeredAt, roundSeed))[0]?.id ?? null
          : null;
      const scores = (r: { id: string; correct: boolean }) =>
        g.game_mode === 'hardcore' ? r.id === winnerId : r.correct;

      const won = await updateGameIfPhase(
        gameId,
        'checking',
        {
          phase: 'result',
          answer_correct: anyCorrect,
          last_points: anyCorrect ? 1 : 0,
          phase_deadline: deadlineIn(RESULT_TIME_SECONDS),
        },
        { expectedQuestionIndex: qIdx, expectedDeadline },
      );

      if (won) {
        await Promise.allSettled(
          results.map((r) =>
            updatePlayer(r.id, {
              correct: r.correct,
              score: r.score + (scores(r) ? 1 : 0),
            })
          )
        );
      }
    } finally {
      judgingRef.current = false;
    }
  }, [gameId]);

  // =======================================================
  // 3. RESOLVE A MULTIPLE-CHOICE ROUND — score every correct pick (+1).
  //    Re-fetches players so we use AUTHORITATIVE picks. Guarded on
  //    (phase='question', current_question_index, phase_deadline).
  // =======================================================
  const resolveMcRound = useCallback(async () => {
    const g = gameRef.current;
    if (!g || g.phase !== 'question') return;
    const qIdx = g.current_question_index;
    const expectedDeadline = g.phase_deadline;
    // Wait for any in-flight local MC pick to commit before reading authoritative DB picks.
    await mcPickChainRef.current.catch(() => {});
    const roster = await fetchPlayers(gameId);
    if (roster === null) {
      throw new Error('Failed to fetch players for MC resolution');
    }
    const q = g.questions[qIdx];
    const roundStartMs =
      roundStartMsRef.current?.qIdx === qIdx ? roundStartMsRef.current.startMs : null;

    // Ignore leftover picks from the previous round (answered_at outside
    // this question's window) — same guard as the early-advance ticker.
    const live = (p: Player) =>
      answerBelongsToRound(p, true, expectedDeadline, answerSeconds(g), roundStartMs);

    const correctOf = (p: Player) =>
      live(p) &&
      isMcAnswerCorrect(q?.options?.[p.mc_index!] ?? '', q?.correct_answer);

    const anyCorrect = roster.some(correctOf);

    const roundSeed = `${gameId}:${qIdx}`;
    const winnerId =
      g.game_mode === 'hardcore'
        ? roster
            .filter(correctOf)
            .sort((a, b) => compareHardcoreOrder(a.id, answeredMs(a), b.id, answeredMs(b), roundSeed))[0]?.id ?? null
        : null;
    const scores = (p: Player) =>
      g.game_mode === 'hardcore' ? p.id === winnerId : correctOf(p);

    const won = await updateGameIfPhase(
      gameId,
      'question',
      {
        phase: 'result',
        answer_correct: anyCorrect,
        last_points: anyCorrect ? 1 : 0,
        phase_deadline: deadlineIn(RESULT_TIME_SECONDS),
      },
      { expectedQuestionIndex: qIdx, expectedDeadline },
    );

    if (won) {
      await Promise.allSettled(
        roster.map((p) =>
          updatePlayer(p.id, {
            correct: correctOf(p),
            score: p.score + (scores(p) ? 1 : 0),
          })
        )
      );
    }
  }, [gameId]);

  // =======================================================
  // 4. ADVANCE TO NEXT QUESTION (or end). Guarded on
  //    (phase='result', current_question_index, phase_deadline).
  // =======================================================
  const advanceToNext = useCallback(async () => {
    const g = gameRef.current;
    if (!g || g.phase !== 'result') return;
    const qIdx = g.current_question_index;
    const expectedDeadline = g.phase_deadline;
    const nextIndex = qIdx + 1;

    if (nextIndex >= g.questions.length) {
      await updateGameIfPhase(
        gameId,
        'result',
        {
          phase: 'ended',
          status: 'ended',
          phase_deadline: null,
        },
        { expectedQuestionIndex: qIdx, expectedDeadline },
      );
    } else {
      const resetCutoffIso = new Date(serverNow() - 500).toISOString();
      const won = await updateGameIfPhase(
        gameId,
        'result',
        {
          current_question_index: nextIndex,
          answer_correct: null,
          last_points: 0,
          ...roundStartPatch(g, nextIndex),
        },
        { expectedQuestionIndex: qIdx, expectedDeadline },
      );
      if (won) {
        try {
          await resetPlayersForRound(gameId, resetCutoffIso);
        } catch {
          // Stale picks are still ignored by answerBelongsToRound until next reset.
        }
      }
    }
  }, [gameId]);

  // =======================================================
  // 5. THE TICKER — recompute the countdown + run any due transition.
  //    Only seated, non-removed players may drive DB transitions.
  // =======================================================
  useEffect(() => {
    const interval = setInterval(async () => {
      const g = gameRef.current;
      if (!g) return;
      const roster = playersRef.current;

      setTimeLeft(secondsUntil(g.phase_deadline));
      setTimeLeftMs(msUntil(g.phase_deadline));

      // Kicked/banned players and unseated spectators must NEVER advance or score rounds.
      const meNow = roster.find((p) => p.client_id === clientId);
      if (removedRef.current || !meNow) return;

      const qIdx = g.current_question_index;
      const mcRound = questionUsesMc(g);
      const answerablePhase = g.phase === 'question' || g.phase === 'answering';
      const phaseSecs = answerSeconds(g);

      // Anchor this round's opening timestamp once when the answerable phase starts
      // so legacy deadline shrinks never shift the valid answer window into Round N-1.
      if (answerablePhase && g.phase_deadline) {
        if (roundStartMsRef.current?.qIdx !== qIdx) {
          const endMs = new Date(g.phase_deadline).getTime();
          roundStartMsRef.current = {
            qIdx,
            startMs: endMs - phaseSecs * 1000,
          };
        }
      }

      const roundStartMs =
        roundStartMsRef.current?.qIdx === qIdx ? roundStartMsRef.current.startMs : null;

      const liveAnswer = (p: Player) =>
        answerBelongsToRound(p, mcRound, g.phase_deadline, phaseSecs, roundStartMs);

      // A round is ready for early-advance as soon as NO player holds a stale
      // pre-reset pick from an earlier round (even if someone answered in <100ms
      // or a legacy mode shrank the deadline).
      const hasStalePick = roster.some((p) => hasAnswered(p, mcRound) && !liveAnswer(p));
      if (answerablePhase && g.phase_deadline && !hasStalePick) {
        roundReadyRef.current = qIdx;
      }
      const roundReady = answerablePhase && roundReadyRef.current === qIdx;

      // --- FIRST-ANSWER RACE (legacy 'classic'/'think' only) ---
      if (shrinksOnFirstAnswer(g) &&
          roundReady &&
          g.phase_deadline &&
          shrunkDeadline.current !== g.phase_deadline &&
          roster.some(liveAnswer) &&
          msUntil(g.phase_deadline) > (FIRST_ANSWER_GRACE_SECONDS + 0.4) * 1000) {
        shrunkDeadline.current = g.phase_deadline;
        void updateGameIfDeadline(gameId, g.phase, g.phase_deadline, {
          phase_deadline: deadlineIn(FIRST_ANSWER_GRACE_SECONDS),
        });
        return;
      }

      // --- EARLY ADVANCE: everyone has answered before the timer ends. ---
      const everyoneAnswered =
        roundReady &&
        roster.length > 0 && roster.every(liveAnswer);

      const earlyKey = `${qIdx}:${g.phase_deadline}`;
      if (g.phase === 'question' && everyoneAnswered &&
          pendingMcWritesRef.current === 0 &&
          earlyDoneRef.current !== earlyKey) {
        earlyDoneRef.current = earlyKey;
        try {
          await resolveMcRound();
        } catch (err) {
          console.error('[useGameState] early MC resolve error:', err);
          earlyDoneRef.current = null;
        }
        return;
      }

      if (g.phase === 'answering' && everyoneAnswered &&
          pendingVoiceWritesRef.current === 0 &&
          earlyDoneRef.current !== earlyKey) {
        earlyDoneRef.current = earlyKey;
        try {
          const won = await updateGameIfPhase(
            gameId,
            'answering',
            {
              phase: 'checking',
              phase_deadline: deadlineIn(CHECK_TIMEOUT_SECONDS),
            },
            { expectedQuestionIndex: qIdx, expectedDeadline: g.phase_deadline },
          );
          if (won) void runVoiceCheck().catch((e) => console.error('[useGameState] voice check error:', e));
        } catch (err) {
          console.error('[useGameState] early voice advance error:', err);
          earlyDoneRef.current = null;
        }
        return;
      }

      // --- has the current phase's deadline passed? (server time) ---
      if (!g.phase_deadline) return;
      const expired = new Date(g.phase_deadline).getTime() <= serverNow();
      if (!expired) return;

      const actKey = `${qIdx}:${g.phase}:${g.phase_deadline}`;
      if (actedDeadline.current === actKey) return;
      actedDeadline.current = actKey;

      const phaseGuards = { expectedQuestionIndex: qIdx, expectedDeadline: g.phase_deadline };
      try {
        switch (g.phase) {
          case 'thinking':
            await updateGameIfPhase(gameId, 'thinking', afterThinkPatch(g), phaseGuards);
            break;

          case 'question':
            await resolveMcRound();
            break;

          case 'answering': {
            const won = await updateGameIfPhase(
              gameId,
              'answering',
              {
                phase: 'checking',
                phase_deadline: deadlineIn(CHECK_TIMEOUT_SECONDS),
              },
              phaseGuards,
            );
            if (won) void runVoiceCheck().catch((e) => console.error('[useGameState] voice check error:', e));
            break;
          }

          case 'checking':
            // Safety net: the judge client vanished mid-check.
            await updateGameIfPhase(
              gameId,
              'checking',
              {
                phase: 'result',
                answer_correct: false,
                last_points: 0,
                phase_deadline: deadlineIn(RESULT_TIME_SECONDS),
              },
              phaseGuards,
            );
            break;

          case 'result':
            await advanceToNext();
            break;
        }
      } catch (err) {
        console.error('[useGameState] tick transition error:', err);
        actedDeadline.current = null;
      }
    }, TICK_INTERVAL_MS);

    return () => clearInterval(interval);
  }, [gameId, clientId, runVoiceCheck, resolveMcRound, advanceToNext]);

  // =======================================================
  // 6. ACTIONS
  // =======================================================

  // Join / re-attach to a seat. Returns player row, null if full/banned, throws on network error.
  const join = useCallback(async (name: string, asHost: boolean) => {
    const result = await joinGame(gameId, clientId, name, asHost);
    if (!result.ok) {
      if (result.reason === 'banned') setRemoved(true);
      if (result.reason === 'error') {
        throw new Error('Could not connect to the game. Please try again.');
      }
      const list = await fetchPlayers(gameId);
      if (list !== null) setPlayers(list);
      return null;
    }
    const list = await fetchPlayers(gameId);
    if (list !== null) setPlayers(list);
    return result.player;
  }, [gameId, clientId]);

  // Start the match (host only). Resets every player, then opens round 1.
  const startGame = useCallback(async () => {
    const meNow = playersRef.current.find((p) => p.client_id === clientId);
    if (!meNow || meNow.role !== 'host') return;
    await resetPlayersForMatch(gameId);
    // R1: unlist public rooms forever when the quiz starts (is_public true → false only).
    await updateGame(gameId, {
      status: 'playing',
      is_public: false,
      current_question_index: 0,
      answer_correct: null,
      last_points: 0,
      ...roundStartPatch(gameRef.current),
    });
  }, [gameId, clientId]);

  // Pick a multiple-choice option (records MY pick only).
  //   • 'regular' → serialized updates so rapid changes never land out of order;
  //     always ensures a current-round `answered_at` timestamp.
  //   • 'hardcore'/legacy → immediate local lock + DB CAS (`mc_index IS NULL`)
  //     so double-taps cannot bypass the one-shot lock.
  const submitMCAnswer = useCallback(async (optionIndex: number) => {
    const g = gameRef.current;
    const meNow = playersRef.current.find((p) => p.client_id === clientId);
    if (!g || !meNow || !questionUsesMc(g)) return;
    if (g.phase !== 'question') return;

    const roundKey = `${g.id}:${g.current_question_index}`;
    const canChange = g.game_mode === 'regular';
    const roundStartMs =
      roundStartMsRef.current?.qIdx === g.current_question_index
        ? roundStartMsRef.current.startMs
        : g.phase_deadline
          ? new Date(g.phase_deadline).getTime() - answerSeconds(g) * 1000
          : null;
    // 1s slack accommodates slight client clock skew while strictly excluding
    // answers from the previous round (which ended at least RESULT_TIME_SECONDS ago).
    const roundStartIso =
      roundStartMs !== null ? new Date(roundStartMs - 1000).toISOString() : undefined;
    const alreadyPickedThisRound = answerBelongsToRound(
      meNow,
      true,
      g.phase_deadline,
      answerSeconds(g),
      roundStartMs,
    );

    if (!canChange) {
      if (alreadyPickedThisRound || lockedMcRoundRef.current === roundKey) return;
      lockedMcRoundRef.current = roundKey;
      const stampedAt = new Date(serverNow()).toISOString();
      pendingMcWritesRef.current += 1;
      // Optimistically reflect lock locally immediately; ticker waits for
      // pendingMcWritesRef === 0 before early-advancing.
      const optimistic = playersRef.current.map((p) =>
        p.id === meNow.id ? { ...p, mc_index: optionIndex, answered_at: stampedAt } : p,
      );
      playersRef.current = optimistic;
      setPlayers(optimistic);

      const runHardcore = async () => {
        try {
          const updated = await updatePlayer(
            meNow.id,
            { mc_index: optionIndex, answered_at: stampedAt },
            { onlyIfMcNull: true, roundStartIso },
          );
          if (!updated) {
            lockedMcRoundRef.current = null;
            const latest = await fetchPlayers(gameId);
            if (latest !== null) setPlayers(latest);
          }
        } catch (err) {
          lockedMcRoundRef.current = null;
          throw err;
        } finally {
          pendingMcWritesRef.current = Math.max(0, pendingMcWritesRef.current - 1);
        }
      };
      const nextPromise = mcPickChainRef.current.then(runHardcore, runHardcore);
      mcPickChainRef.current = nextPromise.catch(() => {});
      await nextPromise;
      return;
    }

    // Regular mode: serialize writes so rapid A→B→C taps land in strict order.
    const stampedAt = alreadyPickedThisRound && meNow.answered_at
      ? meNow.answered_at
      : new Date(serverNow()).toISOString();
    pendingMcWritesRef.current += 1;
    const optimistic = playersRef.current.map((p) =>
      p.id === meNow.id ? { ...p, mc_index: optionIndex, answered_at: stampedAt } : p,
    );
    playersRef.current = optimistic;
    setPlayers(optimistic);

    const runRegular = async () => {
      try {
        await updatePlayer(meNow.id, { mc_index: optionIndex, answered_at: stampedAt });
      } finally {
        pendingMcWritesRef.current = Math.max(0, pendingMcWritesRef.current - 1);
      }
    };
    const nextPromise = mcPickChainRef.current.then(runRegular, runRegular);
    mcPickChainRef.current = nextPromise.catch(() => {});
    await nextPromise;
  }, [clientId, gameId]);

  // Live transcript update (voice). Writes to MY row only while answering.
  const updateTranscript = useCallback(async (text: string) => {
    const g = gameRef.current;
    const meNow = playersRef.current.find((p) => p.client_id === clientId);
    if (!g || g.phase !== 'answering' || !meNow) return;
    await updatePlayer(meNow.id, { transcript: text });
  }, [clientId]);

  // Finish answering early (voice), or flush final buffered answer during the
  // immediate `answering → checking` timeout grace window (`allowChecking: true`).
  const finishAnswer = useCallback(async (
    finalText?: string,
    opts?: { allowChecking?: boolean },
  ) => {
    const g = gameRef.current;
    const meNow = playersRef.current.find((p) => p.client_id === clientId);
    if (!g || !meNow) return;
    const phaseOk =
      g.phase === 'answering' ||
      (Boolean(opts?.allowChecking) && g.phase === 'checking');
    if (!phaseOk) return;

    const roundKey = `${g.id}:${g.current_question_index}`;
    const roundStartMs =
      roundStartMsRef.current?.qIdx === g.current_question_index
        ? roundStartMsRef.current.startMs
        : g.phase === 'answering' && g.phase_deadline
          ? new Date(g.phase_deadline).getTime() - answerSeconds(g) * 1000
          : null;
    const roundStartIso =
      roundStartMs !== null ? new Date(roundStartMs - 1000).toISOString() : undefined;
    const alreadyDoneThisRound =
      g.phase === 'answering'
        ? answerBelongsToRound(meNow, false, g.phase_deadline, answerSeconds(g), roundStartMs)
        : meNow.done;

    if (alreadyDoneThisRound || lockedVoiceRoundRef.current === roundKey) return;
    lockedVoiceRoundRef.current = roundKey;

    const stampedAt =
      alreadyDoneThisRound && meNow.answered_at
        ? meNow.answered_at
        : new Date(serverNow()).toISOString();
    const patch: Partial<Player> = { done: true, answered_at: stampedAt };
    if (typeof finalText === 'string') patch.transcript = finalText;

    pendingVoiceWritesRef.current += 1;
    const runVoice = async () => {
      try {
        const updated = await updatePlayer(meNow.id, patch, {
          onlyIfNotDone: true,
          roundStartIso,
        });
        if (!updated) {
          lockedVoiceRoundRef.current = null;
          const latest = await fetchPlayers(gameId);
          if (latest !== null) setPlayers(latest);
        }
      } catch (err) {
        lockedVoiceRoundRef.current = null;
        throw err;
      } finally {
        pendingVoiceWritesRef.current = Math.max(0, pendingVoiceWritesRef.current - 1);
      }
    };
    const nextPromise = voiceWriteChainRef.current.then(runVoice, runVoice);
    voiceWriteChainRef.current = nextPromise.catch(() => {});
    await nextPromise;
  }, [clientId, gameId]);

  // Rematch — send everyone back to the lobby with fresh (or same) questions.
  const rematch = useCallback(async (newQuestions?: Question[]) => {
    await resetPlayersForMatch(gameId);
    await updateGame(gameId, {
      ...(newQuestions ? { questions: newQuestions } : {}),
      status: 'waiting',
      phase: 'waiting',
      current_question_index: 0,
      answer_correct: null,
      last_points: 0,
      phase_deadline: null,
    });
  }, [gameId]);

  // Vote to rematch (idempotent).
  const voteRematch = useCallback(async () => {
    const meNow = playersRef.current.find((p) => p.client_id === clientId);
    if (!meNow) return;
    await updatePlayer(meNow.id, { rematch: true });
  }, [clientId]);

  return {
    game,
    players,
    me,
    loading,
    error,
    removed,
    timeLeft,
    timeLeftMs,
    timerTotal: phaseTotalSeconds(game),
    join,
    submitMCAnswer,
    startGame,
    updateTranscript,
    finishAnswer,
    rematch,
    voteRematch,
  };
}

// Export timing constants for components that need them visually
export {
  THINK_TIME_SECONDS,
  QUESTION_TIME_SECONDS,
  VOICE_ANSWER_SECONDS,
  FIRST_ANSWER_GRACE_SECONDS,
};
