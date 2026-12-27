'use client';

// ============================================================
// Home Page client shell — Landing + game creation for the Host
// ============================================================

import { useCallback, useEffect, useState } from 'react';
import CreateGame  from '@/components/CreateGame';
import PublicGamesBrowser from '@/components/PublicGamesBrowser';
import SetupBanner from '@/components/SetupBanner';
import HomeHeader  from '@/components/HomeHeader';
import HomeDotTexture from '@/components/HomeDotTexture';
import OnboardingModal from '@/components/OnboardingModal';
import HomeSeoContent from '@/components/HomeSeoContent';
import { useAuth } from '@/context/AuthProvider';
import { useLocale } from '@/context/LocaleProvider';
import {
  hasCompletedOnboarding,
  markOnboardingCompleted,
} from '@/lib/onboarding';
import { PageHit } from '@/components/PageHit';

export default function HomePageClient() {
  const [homeView, setHomeView] = useState<'create' | 'browse'>('create');
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [revealCameraSetting, setRevealCameraSetting] = useState(0);
  const { loading: authLoading } = useAuth();
  const { locale } = useLocale();

  useEffect(() => {
    if (authLoading) return;
    if (hasCompletedOnboarding()) return;
    setShowOnboarding(true);
  }, [authLoading]);

  const finishOnboarding = useCallback(() => {
    markOnboardingCompleted();
    setShowOnboarding(false);
  }, []);

  const openCameraSetting = useCallback(() => {
    finishOnboarding();
    setHomeView('create');
    setRevealCameraSetting((n) => n + 1);
  }, [finishOnboarding]);

  return (
    <main className="relative flex flex-col items-center">
      <PageHit path="home" />
      <HomeDotTexture />
      <div className="relative z-10 flex min-h-dvh w-full flex-col items-center justify-center px-4 py-8 sm:px-6 sm:py-12">
        {homeView === 'create' ? (
          <>
            <SetupBanner />
            <HomeHeader />
            <CreateGame
              onBrowseOpen={() => setHomeView('browse')}
              revealCameraSetting={revealCameraSetting}
            />
          </>
        ) : (
          <PublicGamesBrowser onBack={() => setHomeView('create')} />
        )}
      </div>

      {homeView === 'create' && <HomeSeoContent />}

      {showOnboarding && (
        <OnboardingModal
          locale={locale}
          onComplete={finishOnboarding}
          onOpenCameraSetting={openCameraSetting}
        />
      )}
    </main>
  );
}
