// ============================================================
// WhoSmarter — Pure local answer matching for open-ended / voice rounds
//
// Shared by POST /api/check-answer and unit tests.
// Guards against single-letter/filler auto-pass, numeric off-by-one fuzzy
// matches, non-string payloads, and unbounded Levenshtein CPU DoS.
// ============================================================

const MAX_TRANSCRIPT_CHARS = 300;
const MAX_CANDIDATE_CHARS = 200;
const MAX_ACCEPTED_ANSWERS = 12;

// Minimum character similarity (0..1) for a local fuzzy match on non-numeric
// answers of length >= 4.
const CHAR_MATCH_THRESHOLD = 0.72;

// Common short articles/prepositions/fillers that must never count as a
// standalone partial match against a longer canonical answer.
const STOPWORDS = new Set([
  'a', 'an', 'the', 'of', 'in', 'on', 'at', 'to', 'for', 'by', 'is', 'are',
  'was', 'were', 'be', 'it', 'its', 'or', 'and', 'as', 'from', 'with', 'that',
  'this', 'uh', 'um', 'er', 'ah', 'oh', 'like', 'yes', 'no', 'not',
  // Common non-English articles/prepositions
  'el', 'la', 'los', 'las', 'de', 'del', 'le', 'les', 'des', 'du', 'un', 'une',
  'der', 'die', 'das', 'ein', 'eine', 'und', 'von', 'на', 'не', 'да', 'но', 'из', 'по',
]);

/**
 * Normalise text for comparison: Unicode NFC, lowercase, strip punctuation
 * while preserving all Unicode letters and digits (\p{L}\p{N}), collapse spaces.
 */
export function normaliseAnswer(text: string): string {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  let curr = new Array<number>(b.length + 1);

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + cost,
      );
    }
    [prev, curr] = [curr, prev];
  }
  return prev[b.length];
}

function similarity(a: string, b: string): number {
  if (!a && !b) return 1;
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  return 1 - levenshtein(a, b) / maxLen;
}

/** True when `needle` appears as a whole word-token sequence inside `haystack`. */
function containsWholeWords(haystack: string, needle: string): boolean {
  if (!haystack || !needle) return false;
  return ` ${haystack} `.includes(` ${needle} `);
}

function bestSimilarity(transcript: string, candidate: string): number {
  if (!candidate) return 0;
  let best = similarity(transcript, candidate);

  const words = transcript.split(' ').filter(Boolean);
  const span = candidate.split(' ').filter(Boolean).length || 1;
  // Cap sliding-window iterations for bounded CPU even on long transcripts.
  const maxWindows = Math.min(words.length - span + 1, 40);
  for (let i = 0; i < maxWindows; i++) {
    const win = words.slice(i, i + span).join(' ');
    const s = similarity(win, candidate);
    if (s > best) best = s;
  }
  return best;
}

function coerceString(v: unknown, maxLen: number): string {
  if (typeof v === 'string') return v.slice(0, maxLen);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v).slice(0, maxLen);
  return '';
}

export interface LocalMatchResult {
  matched: boolean;
  empty?: boolean;
  method?: 'local' | 'local-fuzzy';
}

export function matchAnswerLocally(
  transcript: unknown,
  correctAnswer: unknown,
  acceptedAnswers?: unknown,
): LocalMatchResult {
  const normTranscript = normaliseAnswer(coerceString(transcript, MAX_TRANSCRIPT_CHARS));
  if (!normTranscript) {
    return { matched: false, empty: true };
  }

  const rawCandidates: string[] = [coerceString(correctAnswer, MAX_CANDIDATE_CHARS)];
  if (Array.isArray(acceptedAnswers)) {
    for (const item of acceptedAnswers.slice(0, MAX_ACCEPTED_ANSWERS)) {
      const s = coerceString(item, MAX_CANDIDATE_CHARS);
      if (s) rawCandidates.push(s);
    }
  }

  const candidates = [...new Set(rawCandidates.map(normaliseAnswer).filter(Boolean))];
  const transcriptWords = normTranscript.split(' ').filter(Boolean);

  for (const candidate of candidates) {
    if (normTranscript === candidate) {
      return { matched: true, method: 'local' };
    }

    const candidateWords = candidate.split(' ').filter(Boolean);

    // 1) Transcript contains the full canonical/accepted answer on word boundaries
    //    (e.g., "um the pacific ocean i think" contains "pacific ocean"),
    //    while capping total word count so guess-spam lists don't auto-pass.
    const maxAllowedWords = Math.max(12, candidateWords.length + 10);
    if (
      transcriptWords.length <= maxAllowedWords &&
      containsWholeWords(normTranscript, candidate)
    ) {
      return { matched: true, method: 'local' };
    }

    // 2) Shortened whole-word match inside a multi-word answer (e.g., "einstein"
    //    for "albert einstein"), ONLY when meaningful (>= 4 chars, not a stopword,
    //    and covers at least 50% of the candidate length). Prevents "a"/"the"/"in"
    //    from matching longer answers.
    if (
      candidateWords.length > 1 &&
      normTranscript.length >= 4 &&
      normTranscript.length >= candidate.length * 0.5 &&
      !STOPWORDS.has(normTranscript) &&
      containsWholeWords(candidate, normTranscript)
    ) {
      return { matched: true, method: 'local' };
    }

    // 3) Fuzzy character match for speech-to-text slips & minor typos.
    //    Skip short answers (< 4 chars), purely numeric answers (years/numbers
    //    like "1945" vs "1946" must match exactly), and long guess-spam lists.
    const isNumericOnly = /^\d+(?:\s+\d+)*$/.test(candidate);
    if (
      !isNumericOnly &&
      candidate.length >= 4 &&
      normTranscript.length >= 3 &&
      transcriptWords.length <= maxAllowedWords
    ) {
      if (bestSimilarity(normTranscript, candidate) >= CHAR_MATCH_THRESHOLD) {
        return { matched: true, method: 'local-fuzzy' };
      }
    }
  }

  return { matched: false };
}
