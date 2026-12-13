import type { Locale } from './messages';

export const LOCALES: Locale[] = ['en', 'ru', 'es', 'fr', 'de', 'ja', 'ar'];

/** AI prompt: which language to generate questions in. */
export function languageInstructionFor(locale: Locale): string {
  const instructions: Record<Locale, string> = {
    en: 'Write all question text and answer options in English.',
    ru: 'Write ALL question text and answer options in Russian.',
    es: 'Write ALL question text and answer options in Spanish.',
    fr: 'Write ALL question text and answer options in French.',
    de: 'Write ALL question text and answer options in German.',
    ja: 'Write ALL question text and answer options in Japanese.',
    ar: 'Write ALL question text and answer options in Arabic.',
  };
  return instructions[locale];
}

/** BCP-47 tag for speech recognition. */
export function speechLangFor(locale: Locale): string {
  const tags: Record<Locale, string> = {
    en: 'en-US',
    ru: 'ru-RU',
    es: 'es-ES',
    fr: 'fr-FR',
    de: 'de-DE',
    ja: 'ja-JP',
    ar: 'ar-SA',
  };
  return tags[locale];
}

/**
 * Best-effort detection of the BCP-47 speech-recognition tag from the quiz
 * text itself (topic + questions). Because the quiz is generated in the
 * topic's language, voice answering should listen in that same language —
 * not the UI language. Every client runs this on the same text, so they all
 * agree without needing a server round-trip.
 *
 * Strategy: unambiguous scripts first (Arabic, Cyrillic, Japanese), then
 * Latin languages via language-specific letters and common question words.
 * Falls back to `fallback` (the UI speech tag) when nothing matches.
 */
export function detectSpeechLang(text: string, fallback = 'en-US'): string {
  if (!text || !text.trim()) return fallback;

  // --- Unambiguous scripts ---
  if (/[\u0600-\u06FF\u0750-\u077F]/.test(text)) return 'ar-SA';            // Arabic
  if (/[\u0400-\u04FF]/.test(text)) return 'ru-RU';                          // Cyrillic
  if (/[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]/.test(text)) return 'ja-JP'; // Kana / Kanji

  // --- Latin-script languages (scored comparison so common English words like
  // "was", "die", "comment", or place names like "Los Angeles" don't hijack
  // English quizzes into German/Spanish/French) ---
  const words = text
    .toLowerCase()
    .replace(/[^\p{L}\s'-]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);

  const countMatches = (set: Set<string>) => {
    let n = 0;
    for (const w of words) {
      if (set.has(w)) n += 1;
    }
    return n;
  };

  const EN_WORDS = new Set([
    'what', 'which', 'who', 'where', 'when', 'why', 'how', 'whose', 'whom',
    'the', 'is', 'are', 'was', 'were', 'did', 'does', 'has', 'have', 'had',
    'from', 'with', 'this', 'that', 'these', 'those', 'their', 'about', 'into',
    'known', 'called', 'named', 'first', 'country', 'city', 'year', 'world',
    'capital', 'largest', 'smallest', 'most', 'between', 'during', 'after',
  ]);
  const ES_WORDS = new Set([
    'qué', 'cuál', 'cuáles', 'quién', 'quiénes', 'dónde', 'cómo', 'cuándo',
    'cuánto', 'cuántos', 'cuántas', 'del', 'una', 'uno', 'unos', 'unas',
    'para', 'por', 'como', 'pero', 'más', 'entre', 'sobre', 'fue', 'fueron',
    'son', 'está', 'están', 'tiene', 'ciudad', 'país', 'año', 'mundo',
    'capital', 'primer', 'primera', 'mayor', 'quien', 'donde', 'cuando', 'cual',
  ]);
  const DE_WORDS = new Set([
    'welche', 'welcher', 'welches', 'welchen', 'welchem', 'wer', 'wann',
    'warum', 'wieso', 'wie', 'woher', 'wohin', 'der', 'das', 'und', 'ist',
    'sind', 'war', 'waren', 'wurde', 'wurden', 'ein', 'eine', 'einer', 'eines',
    'einem', 'einen', 'nicht', 'mit', 'von', 'vom', 'für', 'auf', 'dem', 'den',
    'des', 'oder', 'auch', 'zum', 'zur', 'stadt', 'land', 'jahr', 'welt',
    'hauptstadt', 'erste', 'erster', 'größte', 'heißt',
  ]);
  const FR_WORDS = new Set([
    'quel', 'quelle', 'quels', 'quelles', 'qui', 'où', 'quand', 'pourquoi',
    'combien', 'est', 'sont', 'était', 'étaient', 'une', 'dans', 'pour',
    'avec', 'sur', 'par', 'plus', 'aux', 'du', 'au', 'cette', 'ces', 'des',
    'les', 'pays', 'ville', 'année', 'monde', 'capitale', 'premier', 'première',
    'entre', 'depuis', 'dont', 'être', 'avoir',
  ]);

  const enScore = countMatches(EN_WORDS) * 2;
  let esScore = countMatches(ES_WORDS) * 2;
  let deScore = countMatches(DE_WORDS) * 2;
  let frScore = countMatches(FR_WORDS) * 2;

  // Language-distinctive orthography
  if (/[ñÑ¿¡]/.test(text)) esScore += 5;
  if (/ß/.test(text)) deScore += 5;
  if (/[äöüÄÖÜ]/.test(text)) deScore += 3;
  if (/[œŒçÇ]/.test(text)) frScore += 4;
  // Soft bonus for French/Spanish acute/grave/circumflex accents (capped so a
  // single English loanword like "café" or "naïve" never overrides English words)
  if (/[àâêèîïôûùÀÂÊÈÎÏÔÛÙ]/.test(text)) frScore += 1;
  if (/[áéíóúÁÉÍÓÚ]/.test(text)) esScore += 1;

  // Secondary articles/words only boost a language that already has signal
  const lower = ` ${text.toLowerCase().replace(/\s+/g, ' ')} `;
  if (esScore > 0 && /\b(el|los|las|la)\b/.test(lower)) esScore += 1;
  if (deScore > 0 && /\b(die|was)\b/.test(lower)) deScore += 1;
  if (frScore > 0 && /\b(le|la|comment)\b/.test(lower)) frScore += 1;

  const ranked: Array<{ tag: string; score: number }> = [
    { tag: 'en-US', score: enScore },
    { tag: 'es-ES', score: esScore },
    { tag: 'de-DE', score: deScore },
    { tag: 'fr-FR', score: frScore },
  ].sort((a, b) => b.score - a.score);

  if (ranked[0].score >= 2 && ranked[0].score > ranked[1].score) {
    return ranked[0].tag;
  }

  return fallback;
}

const BROWSER_PREFIX: [string, Locale][] = [
  ['ru', 'ru'],
  ['es', 'es'],
  ['fr', 'fr'],
  ['de', 'de'],
  ['ja', 'ja'],
  ['ar', 'ar'],
];

export function localeFromBrowserLanguage(lang: string): Locale | null {
  const lower = lang.toLowerCase();
  for (const [prefix, locale] of BROWSER_PREFIX) {
    if (lower.startsWith(prefix)) return locale;
  }
  return null;
}
