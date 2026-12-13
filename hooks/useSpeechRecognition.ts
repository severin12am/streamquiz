'use client';
// ============================================================
// useSpeechRecognition — Browser Web Speech API wrapper
//
// Listens to the microphone and returns a live transcript.
// Currently using the browser's built-in recognition (Chrome).
//
// TO SWITCH TO OPENAI WHISPER:
//   Replace this hook's internals with:
//   1. Record audio with MediaRecorder
//   2. Send audio blobs to /api/transcribe (an API route you add)
//   3. That route calls openai.audio.transcriptions.create(...)
//   4. Push transcript back via a prop callback or Supabase update
//   The rest of the app doesn't need to change — it just reads
//   the `transcript` string from this hook.
//
// BROWSER SUPPORT:
//   Chrome / Edge: works great
//   Firefox: NOT supported (SpeechRecognition not implemented)
//   Safari: partial support, may require webkit prefix
// ============================================================

import { useEffect, useRef, useState, useCallback } from 'react';
// Type declarations for the Web Speech API live in lib/speech-recognition.d.ts

export interface UseSpeechRecognitionReturn {
  transcript:    string;      // live transcript text
  isListening:   boolean;     // true when microphone is active
  isSupported:   boolean;     // false on Firefox
  startListening: () => void;
  stopListening:  () => void;
  resetTranscript: () => void;
}

export function useSpeechRecognition(
  onTranscriptUpdate?: (text: string) => void,
  lang = 'en-US'  // BCP-47 tag, e.g. 'ru-RU' for Russian
): UseSpeechRecognitionReturn {

  const [transcript,  setTranscript]  = useState('');
  const [isListening, setIsListening] = useState(false);

  const recognitionRef = useRef<SpeechRecognition | null>(null);
  // Keep latest callback in a ref so `recognition.onresult` never invokes a
  // stale mount-time closure (e.g. when `clientId` populates after mount).
  const onTranscriptUpdateRef = useRef(onTranscriptUpdate);
  useEffect(() => {
    onTranscriptUpdateRef.current = onTranscriptUpdate;
  }, [onTranscriptUpdate]);

  // Track real engine lifecycle so rapid release→re-hold queues a clean restart
  // once `onend` finishes instead of throwing swallowed `InvalidStateError`.
  const activeRef = useRef(false);
  const stoppingRef = useRef(false);
  const pendingRestartRef = useRef(false);

  // Check once on mount whether the browser supports Speech API
  const isSupported =
    typeof window !== 'undefined' &&
    !!(window.SpeechRecognition || window.webkitSpeechRecognition);

  // -------------------------------------------------------
  // Create the recognition instance
  // -------------------------------------------------------
  useEffect(() => {
    if (!isSupported) return;

    let disposed = false;
    const SpeechRecognitionAPI =
      window.SpeechRecognition || window.webkitSpeechRecognition!;

    const recognition = new SpeechRecognitionAPI();

    // continuous: keeps listening instead of stopping after first phrase
    recognition.continuous    = true;
    // interimResults: gives partial results as the user speaks
    recognition.interimResults = true;
    recognition.lang           = lang;

    recognition.onresult = (event: SpeechRecognitionEvent) => {
      if (disposed) return;
      let fullTranscript = '';
      for (let i = 0; i < event.results.length; i++) {
        fullTranscript += event.results[i][0].transcript;
      }
      setTranscript(fullTranscript);
      onTranscriptUpdateRef.current?.(fullTranscript);
    };

    recognition.onerror = (event: SpeechRecognitionErrorEvent) => {
      if (disposed) return;
      // 'no-speech' and 'aborted' are common and not real errors — suppress them
      if (event.error !== 'no-speech' && event.error !== 'aborted') {
        console.error('[SpeechRecognition] error:', event.error);
      }
    };

    recognition.onend = () => {
      if (disposed) return;
      activeRef.current = false;
      stoppingRef.current = false;
      if (pendingRestartRef.current) {
        pendingRestartRef.current = false;
        try {
          setTranscript('');
          recognition.start();
          activeRef.current = true;
          setIsListening(true);
          return;
        } catch {
          // Fall through to stopped state
        }
      }
      setIsListening(false);
    };

    recognitionRef.current = recognition;

    return () => {
      disposed = true;
      activeRef.current = false;
      stoppingRef.current = false;
      pendingRestartRef.current = false;
      recognition.onresult = null;
      recognition.onerror = null;
      recognition.onend = null;
      try { recognition.abort(); } catch { /* noop */ }
      if (recognitionRef.current === recognition) {
        recognitionRef.current = null;
      }
      setIsListening(false);
    };
  }, [isSupported, lang]);

  const startListening = useCallback(() => {
    const rec = recognitionRef.current;
    if (!rec) return;
    if (stoppingRef.current) {
      // Previous stop() hasn't fired onend yet — queue restart immediately on end.
      pendingRestartRef.current = true;
      setTranscript('');
      setIsListening(true);
      return;
    }
    if (activeRef.current) return;
    try {
      // Clear last round's words so the new answer starts blank.
      setTranscript('');
      rec.start();
      activeRef.current = true;
      setIsListening(true);
    } catch {
      // Can throw if already started — safe to ignore
    }
  }, []);

  const stopListening = useCallback(() => {
    pendingRestartRef.current = false;
    const rec = recognitionRef.current;
    if (!rec) {
      setIsListening(false);
      return;
    }
    if (activeRef.current && !stoppingRef.current) {
      stoppingRef.current = true;
      try { rec.stop(); } catch { stoppingRef.current = false; activeRef.current = false; }
    }
    setIsListening(false);
  }, []);

  const resetTranscript = useCallback(() => {
    setTranscript('');
  }, []);

  return {
    transcript,
    isListening,
    isSupported,
    startListening,
    stopListening,
    resetTranscript,
  };
}
