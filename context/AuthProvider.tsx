'use client';
// ============================================================
// AuthProvider — host-only Google sign-in (Supabase Auth)
//
// Only the HOST signs in (to create games). Guests never sign in; they
// join via the invite link using the anonymous Supabase key, exactly as
// before. This context exposes the current session to the UI and gives a
// one-call Google sign-in / sign-out.
//
// The access token is what the server (/api/create-game) verifies before
// creating a game, so only authenticated users can spend AI credits.
// ============================================================

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import type { Session, User } from '@supabase/supabase-js';
import { supabase, isMisconfigured } from '@/lib/supabase';

interface AuthContextValue {
  user: User | null;
  session: Session | null;
  /** True until the initial session check resolves (avoids UI flicker). */
  loading: boolean;
  /** Begin the Google OAuth redirect flow. */
  signInWithGoogle: (returnPath?: string) => Promise<void>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(!isMisconfigured);

  useEffect(() => {
    // Without Supabase env vars there's nothing to authenticate against.
    if (isMisconfigured) return;

    let active = true;

    supabase.auth
      .getSession()
      .then(({ data }) => {
        if (!active) return;
        setSession(data.session);
        setLoading(false);
      })
      .catch(() => {
        if (active) setLoading(false);
      });

    // Fires on sign-in, sign-out, token refresh, and after the OAuth
    // redirect completes (detectSessionInUrl).
    const { data: sub } = supabase.auth.onAuthStateChange((_event, next) => {
      setSession(next);
      setLoading(false);
    });

    return () => {
      active = false;
      sub.subscription.unsubscribe();
    };
  }, []);

  const signInWithGoogle = useCallback(async (returnPath?: string) => {
    let redirectTo: string | undefined;
    if (typeof window !== 'undefined') {
      if (returnPath && returnPath.startsWith('/') && !returnPath.startsWith('//')) {
        redirectTo = `${window.location.origin}${returnPath}`;
      } else {
        redirectTo = window.location.origin;
      }
    }
    const { error } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo },
    });
    if (error) throw error;
  }, []);

  const signOut = useCallback(async () => {
    await supabase.auth.signOut();
    setSession(null);
  }, []);

  const value = useMemo(
    () => ({
      user: session?.user ?? null,
      session,
      loading,
      signInWithGoogle,
      signOut,
    }),
    [session, loading, signInWithGoogle, signOut],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
