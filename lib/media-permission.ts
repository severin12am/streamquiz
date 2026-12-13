// ============================================================
// Session flag: player already said no to camera/mic.
// Stops automatic getUserMedia retries from re-prompting.
// Cleared only after a successful capture or an explicit tap-to-retry.
// ============================================================

const MEDIA_DENIED_KEY = 'whosmarter-media-permission-denied';

export type MediaPermissionMode = 'camera' | 'audio';

function storageKey(mode: MediaPermissionMode): string {
  return `${MEDIA_DENIED_KEY}:${mode}`;
}

export function hasDeniedMediaPermission(mode: MediaPermissionMode = 'camera'): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return sessionStorage.getItem(storageKey(mode)) === '1';
  } catch {
    return false;
  }
}

export function markMediaPermissionDenied(mode: MediaPermissionMode = 'camera'): void {
  if (typeof window === 'undefined') return;
  try {
    sessionStorage.setItem(storageKey(mode), '1');
  } catch {
    // Private mode / quota — in-memory ref in useMeshWebRTC still holds.
  }
}

export function clearMediaPermissionDenied(mode?: MediaPermissionMode): void {
  if (typeof window === 'undefined') return;
  try {
    if (mode) {
      sessionStorage.removeItem(storageKey(mode));
    } else {
      sessionStorage.removeItem(storageKey('camera'));
      sessionStorage.removeItem(storageKey('audio'));
    }
    sessionStorage.removeItem(MEDIA_DENIED_KEY);
  } catch {
    // Ignore.
  }
}
