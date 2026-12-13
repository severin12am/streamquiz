'use client';
// ============================================================
// useStreamStatus — live mic/camera health for ONE media stream.
//
// Given a player's MediaStream (local or remote), this reports whether a
// mic / camera track is actually present and producing data, plus a live
// audio level so the UI can show who is really being heard. It's the data
// behind the per-tile status badges that make it obvious WHY you can't
// see or hear someone:
//
//   • no audio track at all      → their mic/permission is the problem
//   • audio track but muted=true → no audio is currently reaching us
//   • audioLevel stays at 0       → mic captured but silent / not talking
//   • no video track (cams on)    → their camera is the problem
//
// Audio level is measured with the Web Audio API (an AnalyserNode that is
// NOT connected to the speakers, so it never produces sound or echo).
// ============================================================

import { useEffect, useRef, useState } from 'react';

export interface StreamStatus {
  /** An audio track exists on the stream. */
  hasAudio: boolean;
  /** The audio track is enabled (not locally muted via push-to-talk). */
  audioEnabled: boolean;
  /** The audio track is muted = no media is flowing right now. */
  audioMuted: boolean;
  /** Smoothed mic loudness, 0 (silent) → 1 (loud). */
  audioLevel: number;
  /** True when audioLevel is above the "is making sound" threshold. */
  speaking: boolean;
  /** A video track exists on the stream. */
  hasVideo: boolean;
  /** The video track is live and unmuted (actually delivering frames). */
  videoLive: boolean;
}

const SILENT: StreamStatus = {
  hasAudio: false,
  audioEnabled: false,
  audioMuted: false,
  audioLevel: 0,
  speaking: false,
  hasVideo: false,
  videoLive: false,
};

const SPEAKING_THRESHOLD = 0.06;

// Browsers cap the number of live AudioContexts (~6), so every tile shares
// ONE context instead of opening its own. Each tile still gets its own
// source + analyser node off this shared context.
let sharedCtx: AudioContext | null = null;
let resumeListenersAttached = false;

function ensureAudioContextUnlock(): void {
  if (typeof window === 'undefined' || resumeListenersAttached) return;
  if (!sharedCtx || sharedCtx.state !== 'suspended') return;
  resumeListenersAttached = true;
  const unlock = () => {
    if (sharedCtx && sharedCtx.state === 'suspended') {
      sharedCtx.resume().catch(() => {});
    }
    if (!sharedCtx || sharedCtx.state === 'running') {
      window.removeEventListener('pointerdown', unlock, true);
      window.removeEventListener('keydown', unlock, true);
      resumeListenersAttached = false;
    }
  };
  window.addEventListener('pointerdown', unlock, { passive: true, capture: true });
  window.addEventListener('keydown', unlock, { passive: true, capture: true });
}

function getSharedAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  if (sharedCtx && sharedCtx.state !== 'closed') {
    if (sharedCtx.state === 'suspended') ensureAudioContextUnlock();
    return sharedCtx;
  }
  try {
    const Ctx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    sharedCtx = new Ctx();
    if (sharedCtx.state === 'suspended') ensureAudioContextUnlock();
    return sharedCtx;
  } catch {
    return null;
  }
}

export function useStreamStatus(stream: MediaStream | null): StreamStatus {
  const [status, setStatus] = useState<StreamStatus>(SILENT);
  const levelRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    let initialTimer: ReturnType<typeof setTimeout> | null = null;
    let analyser: AnalyserNode | null = null;
    let source: MediaStreamAudioSourceNode | null = null;
    let data: Uint8Array<ArrayBuffer> | null = null;
    let boundAudioTrackId: string | null = null;

    const teardownAudio = () => {
      try { source?.disconnect(); } catch { /* noop */ }
      try { analyser?.disconnect(); } catch { /* noop */ }
      source = null;
      analyser = null;
      data = null;
      boundAudioTrackId = null;
      levelRef.current = 0;
    };

    const bindAudio = () => {
      const aTrack = stream?.getAudioTracks()[0] ?? null;
      if (!stream || !aTrack) {
        if (source || analyser || boundAudioTrackId) teardownAudio();
        return;
      }
      if (boundAudioTrackId === aTrack.id && analyser) return;
      teardownAudio();
      const audioCtx = getSharedAudioContext();
      if (!audioCtx) return;
      try {
        if (audioCtx.state === 'suspended') {
          audioCtx.resume().catch(() => {});
          ensureAudioContextUnlock();
        }
        source = audioCtx.createMediaStreamSource(stream);
        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.6;
        source.connect(analyser); // NOT connected to destination → silent
        data = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
        boundAudioTrackId = aTrack.id;
      } catch {
        teardownAudio();
      }
    };

    bindAudio();

    const onTracksChanged = () => {
      if (cancelled) return;
      bindAudio();
      tick();
    };

    const measure = () => {
      let level = 0;
      if (analyser && data) {
        analyser.getByteTimeDomainData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) {
          const v = (data[i] - 128) / 128; // -1 → 1
          sum += v * v;
        }
        const rms = Math.sqrt(sum / data.length); // 0 → ~1
        // Smooth so the meter doesn't flicker.
        level = Math.max(rms, levelRef.current * 0.8);
      }
      if (level < 0.005) level = 0;
      levelRef.current = level;
      return level;
    };

    const tick = () => {
      if (cancelled) return;
      if (!stream) {
        levelRef.current = 0;
        // Stable constant reference → React skips the re-render.
        setStatus(SILENT);
        return;
      }
      const aTrack = stream.getAudioTracks()[0] ?? null;
      const vTrack = stream.getVideoTracks()[0] ?? null;
      if ((aTrack?.id ?? null) !== boundAudioTrackId) {
        bindAudio();
      }
      const rawLevel = aTrack && aTrack.enabled && !aTrack.muted ? measure() : (levelRef.current = 0);
      // Quantize so silent/steady tiles never trigger pointless React re-renders.
      const quantizedLevel = rawLevel < 0.01 ? 0 : Math.round(rawLevel * 50) / 50;

      const next: StreamStatus = {
        hasAudio: !!aTrack,
        audioEnabled: !!aTrack && aTrack.enabled,
        audioMuted: !!aTrack && aTrack.muted,
        audioLevel: quantizedLevel,
        speaking: !!aTrack && aTrack.enabled && !aTrack.muted && rawLevel > SPEAKING_THRESHOLD,
        hasVideo: !!vTrack,
        videoLive: !!vTrack && vTrack.readyState === 'live' && !vTrack.muted,
      };

      setStatus((prev) =>
        prev.hasAudio === next.hasAudio &&
        prev.audioEnabled === next.audioEnabled &&
        prev.audioMuted === next.audioMuted &&
        prev.audioLevel === next.audioLevel &&
        prev.speaking === next.speaking &&
        prev.hasVideo === next.hasVideo &&
        prev.videoLive === next.videoLive
          ? prev
          : next
      );
    };

    if (stream) {
      stream.addEventListener('addtrack', onTracksChanged);
      stream.addEventListener('removetrack', onTracksChanged);
    }

    // ~8 updates/sec is plenty for status badges + a level meter, and keeps
    // re-renders cheap even with six tiles on screen at once.
    timer = setInterval(tick, 120);
    initialTimer = setTimeout(tick, 0);

    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
      if (initialTimer) clearTimeout(initialTimer);
      if (stream) {
        stream.removeEventListener('addtrack', onTracksChanged);
        stream.removeEventListener('removetrack', onTracksChanged);
      }
      // Only tear down this tile's nodes — the shared context stays alive.
      teardownAudio();
      setStatus(SILENT);
    };
  }, [stream]);

  return status;
}
