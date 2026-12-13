'use client';

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

export const OPS_SECRET_KEY = 'whosmarter_ops_dashboard_secret';

const listeners = new Set<() => void>();
let memorySecret = '';

function emit() {
  listeners.forEach((l) => l());
}

function subscribe(onStoreChange: () => void) {
  listeners.add(onStoreChange);
  return () => {
    listeners.delete(onStoreChange);
  };
}

function readSecret(): string {
  if (typeof window === 'undefined') return '';
  try {
    const stored = sessionStorage.getItem(OPS_SECRET_KEY);
    return (stored || memorySecret || '').trim();
  } catch {
    return memorySecret.trim();
  }
}

export function persistOpsSecret(key: string) {
  const trimmed = key.trim();
  if (!trimmed) return;
  memorySecret = trimmed;
  try {
    sessionStorage.setItem(OPS_SECRET_KEY, trimmed);
  } catch {
    // Restricted storage mode — keep in memory only.
  }
  emit();
}

export function clearOpsSecret() {
  memorySecret = '';
  try {
    sessionStorage.removeItem(OPS_SECRET_KEY);
  } catch {
    // Ignore storage errors.
  }
  emit();
}

export function useOpsSecret() {
  const secret = useSyncExternalStore(subscribe, readSecret, () => '');
  const [draft, setDraft] = useState('');
  const [verifiedSecret, setVerifiedSecret] = useState<string | null>(null);
  const [failedSecret, setFailedSecret] = useState<string | null>(null);
  const [verifyError, setVerifyError] = useState<string | null>(null);

  // Validate any persisted secret against the server before marking unlocked.
  useEffect(() => {
    if (!secret || verifiedSecret === secret) return;
    const ac = new AbortController();
    fetch('/api/ops/telemetry?check=1', {
      headers: { 'X-Ops-Dashboard-Secret': secret },
      cache: 'no-store',
      signal: ac.signal,
    })
      .then((res) => {
        if (ac.signal.aborted) return;
        if (res.ok) {
          setVerifiedSecret(secret);
          setFailedSecret(null);
          setVerifyError(null);
        } else {
          setVerifiedSecret(null);
          setFailedSecret(secret);
          setVerifyError(res.status === 401 ? 'Invalid secret.' : `HTTP ${res.status}`);
          clearOpsSecret();
        }
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setVerifiedSecret(null);
        setFailedSecret(secret);
        setVerifyError(err instanceof Error ? err.message : 'Network error');
      });
    return () => ac.abort();
  }, [secret, verifiedSecret]);

  const unlock = useCallback((key: string) => {
    setFailedSecret(null);
    setVerifyError(null);
    persistOpsSecret(key);
  }, []);

  const lock = useCallback(() => {
    setDraft('');
    setVerifyError(null);
    setVerifiedSecret(null);
    setFailedSecret(null);
    clearOpsSecret();
  }, []);

  const unlocked = Boolean(secret) && verifiedSecret === secret;
  const verifying = Boolean(secret) && verifiedSecret !== secret && failedSecret !== secret;

  return {
    secret,
    draft,
    setDraft,
    unlocked,
    ready: !verifying,
    error: verifyError,
    unlock,
    lock,
  };
}
