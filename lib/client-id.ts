// ============================================================
// Per-browser identity helpers.
//
// A stable `client_id` (stored in localStorage) lets a player reload
// the page and re-attach to their EXISTING seat in the players table
// instead of grabbing a fresh slot. We also remember the last display
// name so returning players don't have to retype it.
// ============================================================

import type { User } from '@supabase/supabase-js';

const CLIENT_ID_KEY = 'whosmarter-client-id';
const NAME_KEY      = 'whosmarter-player-name';
const MAX_NAME_LEN  = 24;

let memoryClientId = '';
let memoryName = '';

/** Stable id for THIS browser. Created once, then reused forever. */
export function getClientId(): string {
  if (typeof window === 'undefined') return '';
  let id: string | null = null;
  try {
    id = localStorage.getItem(CLIENT_ID_KEY);
  } catch {
    id = memoryClientId || null;
  }
  if (!id) {
    id =
      memoryClientId ||
      (typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `c_${Date.now()}_${Math.random().toString(36).slice(2)}`);
    memoryClientId = id;
    try {
      localStorage.setItem(CLIENT_ID_KEY, id);
    } catch {
      // Restricted storage mode — keep in memory for this tab session.
    }
  } else {
    memoryClientId = id;
  }
  return id;
}

/** Last display name this browser used (so we can prefill it). */
export function getSavedName(): string {
  if (typeof window === 'undefined') return '';
  try {
    return localStorage.getItem(NAME_KEY) ?? memoryName;
  } catch {
    return memoryName;
  }
}

export function saveName(name: string): void {
  const trimmed = name.trim();
  memoryName = trimmed;
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(NAME_KEY, trimmed);
  } catch {
    // Restricted storage mode — keep in memory only.
  }
}

/** Best display name when a player should join without typing one. */
export function resolveDefaultPlayerName(
  user?: User | null,
  fallback = 'Player',
): string {
  const saved = getSavedName().trim();
  if (saved) return saved.slice(0, MAX_NAME_LEN);

  const meta = user?.user_metadata;
  const fromMeta = (
    (typeof meta?.full_name === 'string' && meta.full_name) ||
    (typeof meta?.name === 'string' && meta.name) ||
    ''
  ).trim();
  if (fromMeta) return fromMeta.slice(0, MAX_NAME_LEN);

  const emailLocal = user?.email?.split('@')[0]?.trim();
  if (emailLocal) return emailLocal.slice(0, MAX_NAME_LEN);

  return fallback.slice(0, MAX_NAME_LEN);
}
