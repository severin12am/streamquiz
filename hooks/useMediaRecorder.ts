'use client';
// ============================================================
// useMediaRecorder — Records each answer as a video clip
//
// Creates a MediaRecorder from the player's local stream.
// Each answer is recorded as a separate Blob, then collected
// so the user can download them at the end of the game.
//
// Clips are stored in memory (not uploaded anywhere).
// TO CHANGE FORMAT: edit the mimeType below.
// ============================================================

import { useEffect, useRef, useState, useCallback } from 'react';

export interface AnswerClip {
  questionIndex: number;
  role: string;
  blob: Blob;
  url: string; // object URL for download
}

export interface UseMediaRecorderReturn {
  clips: AnswerClip[];
  startRecording: (stream: MediaStream, questionIndex: number, role: string) => void;
  stopRecording:  () => void;
  isRecording:    boolean;
}

function pickRecorderMimeType(): string | undefined {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return undefined;
  }
  const candidates = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp9',
    'video/webm',
    'video/mp4',
  ];
  return candidates.find((type) => {
    try {
      return MediaRecorder.isTypeSupported(type);
    } catch {
      return false;
    }
  });
}

export function useMediaRecorder(): UseMediaRecorderReturn {
  const [clips,       setClips]       = useState<AnswerClip[]>([]);
  const [isRecording, setIsRecording] = useState(false);
  const recorderRef   = useRef<MediaRecorder | null>(null);
  const chunksRef     = useRef<Blob[]>([]);
  const metaRef       = useRef<{ questionIndex: number; role: string } | null>(null);
  const urlsRef       = useRef<string[]>([]);
  const mountedRef    = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const urls = urlsRef.current;
    return () => {
      mountedRef.current = false;
      const rec = recorderRef.current;
      if (rec && rec.state !== 'inactive') {
        try { rec.stop(); } catch { /* noop */ }
      }
      recorderRef.current = null;
      for (const url of urls) {
        try { URL.revokeObjectURL(url); } catch { /* noop */ }
      }
      urls.length = 0;
    };
  }, []);

  const startRecording = useCallback((
    stream: MediaStream,
    questionIndex: number,
    role: string
  ) => {
    if (typeof MediaRecorder === 'undefined') return;
    if (recorderRef.current && recorderRef.current.state !== 'inactive') return;

    const mimeType = pickRecorderMimeType();

    try {
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      chunksRef.current = [];
      metaRef.current   = { questionIndex, role };

      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };

      recorder.onstop = () => {
        if (recorderRef.current === recorder) {
          recorderRef.current = null;
        }
        if (!mountedRef.current) {
          chunksRef.current = [];
          return;
        }
        const resolvedType = recorder.mimeType || mimeType || 'video/webm';
        const blob = new Blob(chunksRef.current, { type: resolvedType });
        chunksRef.current = [];
        if (metaRef.current && blob.size > 0) {
          const url = URL.createObjectURL(blob);
          urlsRef.current.push(url);
          const meta = metaRef.current;
          setClips((prev) => [...prev, { blob, url, ...meta }]);
        }
        setIsRecording(false);
      };

      recorder.onerror = () => {
        if (recorderRef.current === recorder) {
          recorderRef.current = null;
        }
        if (mountedRef.current) setIsRecording(false);
      };

      recorder.start(250); // collect chunks every 250ms
      recorderRef.current = recorder;
      setIsRecording(true);
    } catch (err) {
      console.error('[MediaRecorder] Failed to start recording:', err);
    }
  }, []);

  const stopRecording = useCallback(() => {
    if (recorderRef.current?.state === 'recording') {
      try {
        recorderRef.current.stop();
      } catch {
        // Ignore already-inactive races.
      }
    }
  }, []);

  return { clips, startRecording, stopRecording, isRecording };
}
