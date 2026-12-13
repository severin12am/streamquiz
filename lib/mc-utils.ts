// ============================================================
// Multiple-choice helpers — scoring + AI response cleanup
// ============================================================

import type { Question } from '@/lib/types';

/** Normalize text for MC comparison (trim, lowercase, collapse spaces). */
export function normalizeMcText(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

/** True if the chosen option matches the canonical correct answer. */
export function isMcAnswerCorrect(
  chosen: string,
  correctAnswer: string | undefined
): boolean {
  if (!correctAnswer) return false;
  return normalizeMcText(chosen) === normalizeMcText(correctAnswer);
}

/**
 * Fisher–Yates shuffle returning a new array. Uses Web/Node `crypto.getRandomValues`
 * when available so MC option positions are uniformly randomized (eliminates LLM
 * bias toward slot A/B). Must run server-side once at generation time so every
 * multiplayer client sees the identical A/B/C/D ordering.
 */
function randomIndex(maxExclusive: number): number {
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    const buf = new Uint32Array(1);
    globalThis.crypto.getRandomValues(buf);
    return buf[0] % maxExclusive;
  }
  return Math.floor(Math.random() * maxExclusive);
}

const PIN_LAST_OPTION_RE = /^(all|none|both)\s+of\s+the\s+above\b/i;

export function shuffleMcOptions(
  tuple: [string, string, string, string],
): [string, string, string, string] {
  const arr = [...tuple];
  const pinIdx = arr.findIndex((o) => PIN_LAST_OPTION_RE.test(o.trim()));
  const end = pinIdx >= 0 ? arr.length - 2 : arr.length - 1;
  if (pinIdx >= 0 && pinIdx !== arr.length - 1) {
    [arr[pinIdx], arr[arr.length - 1]] = [arr[arr.length - 1], arr[pinIdx]];
  }
  for (let i = end; i > 0; i--) {
    const j = randomIndex(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr as [string, string, string, string];
}

function letterToOptionIndex(raw: string): number {
  const m = /^(?:option\s+)?([a-d])(?:[.)])?$/i.exec(raw.trim());
  if (!m) return -1;
  return m[1].toUpperCase().charCodeAt(0) - 65;
}

/**
 * Fix up an MC question from the AI (or curated generator):
 *   - require non-empty question text and exactly 4 distinct non-empty options
 *   - align correct_answer to the exact option text (exact, letter A-D, or unambiguous fuzzy)
 *   - shuffle option order so correct answers are uniformly distributed across A/B/C/D
 */
export function sanitizeMcQuestion(raw: Question): Question {
  if (!raw || typeof raw !== 'object') {
    throw new Error('MC question must be an object');
  }

  const question = String(raw.question ?? '').trim();
  if (!question) {
    throw new Error('MC question missing question text');
  }

  const options = Array.isArray(raw.options)
    ? raw.options
        .filter((o) => o !== null && o !== undefined)
        .map((o) => String(o).trim())
        .filter(Boolean)
    : [];

  if (options.length !== 4) {
    throw new Error(
      `MC question must have exactly 4 options (got ${options.length}): ${question.slice(0, 60)}`
    );
  }

  const normalizedOptions = options.map(normalizeMcText);
  if (new Set(normalizedOptions).size !== 4) {
    throw new Error(`MC question has duplicate options: ${question.slice(0, 60)}`);
  }

  const tuple = options as [string, string, string, string];
  let correct = String(raw.correct_answer ?? '').trim();

  if (!correct) {
    throw new Error(`MC question missing correct_answer: ${question.slice(0, 60)}`);
  }

  const normCorrect = normalizeMcText(correct);

  // 1) Exact normalized match → use the option's exact text
  const exactIdx = normalizedOptions.findIndex((o) => o === normCorrect);
  if (exactIdx >= 0) {
    correct = tuple[exactIdx];
  } else {
    // 2) Exact option letter (e.g. "A", "B)", "Option C") when no option text matched
    const letterIdx = letterToOptionIndex(correct);
    if (letterIdx >= 0 && letterIdx < 4) {
      correct = tuple[letterIdx];
    } else {
      // 3) Unambiguous whole-word containment fallback (require >= 3 chars and exactly
      //    ONE matching option so short substrings like "1" or "art" never pick option A)
      const matches: number[] = [];
      for (let i = 0; i < normalizedOptions.length; i++) {
        const opt = normalizedOptions[i];
        const minLen = Math.min(opt.length, normCorrect.length);
        if (minLen < 3) continue;
        const optInCorrect = ` ${normCorrect} `.includes(` ${opt} `);
        const correctInOpt = ` ${opt} `.includes(` ${normCorrect} `);
        if (optInCorrect || correctInOpt) matches.push(i);
      }
      if (matches.length === 1) {
        correct = tuple[matches[0]];
      } else {
        throw new Error(
          `correct_answer "${correct}" does not match any option for: ${question.slice(0, 60)}`
        );
      }
    }
  }

  return {
    ...raw,
    question,
    options: shuffleMcOptions(tuple),
    correct_answer: correct,
  };
}
