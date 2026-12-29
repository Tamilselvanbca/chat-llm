'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

export type VoiceState = 'idle' | 'recording' | 'transcribing' | 'error';

/**
 * Press-to-talk voice search.
 *
 * Records with MediaRecorder and sends the blob to Whisper. Two details that
 * matter more than they look:
 *
 *  - The browser decides the container format, and they disagree (Chrome gives
 *    webm/opus, Safari gives mp4). We ask for what's supported rather than
 *    assuming, and name the file accordingly, because Whisper dispatches on the
 *    extension.
 *  - The mic track is stopped explicitly on every exit path. Leaving it open
 *    keeps the browser's recording indicator lit, which people reasonably read
 *    as an app that is still listening.
 */
export function useVoice(onText: (text: string) => void) {
  const [state, setState] = useState<VoiceState>('idle');
  const [error, setError] = useState<string | null>(null);
  const [level, setLevel] = useState(0);
  const [supported, setSupported] = useState(false);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);

  const cleanup = useCallback(() => {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    audioCtxRef.current?.close().catch(() => {});
    audioCtxRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    recorderRef.current = null;
    setLevel(0);
  }, []);

  useEffect(() => cleanup, [cleanup]);

  useEffect(() => {
    setSupported(
      typeof window !== 'undefined' &&
        !!navigator.mediaDevices?.getUserMedia &&
        typeof MediaRecorder !== 'undefined',
    );
  }, []);

  function pickMime(): { mime: string; ext: string } {
    const options: { mime: string; ext: string }[] = [
      { mime: 'audio/webm;codecs=opus', ext: 'webm' },
      { mime: 'audio/webm', ext: 'webm' },
      { mime: 'audio/mp4', ext: 'mp4' },
      { mime: 'audio/ogg;codecs=opus', ext: 'ogg' },
    ];
    for (const o of options) {
      if (MediaRecorder.isTypeSupported?.(o.mime)) return o;
    }
    return { mime: '', ext: 'webm' };
  }

  const stop = useCallback(() => {
    const rec = recorderRef.current;
    if (rec && rec.state !== 'inactive') rec.stop();
    else {
      cleanup();
      setState('idle');
    }
  }, [cleanup]);

  const start = useCallback(async () => {
    if (!supported) {
      setError('This browser cannot record audio.');
      setState('error');
      return;
    }
    setError(null);

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (err: any) {
      setError(
        err?.name === 'NotAllowedError'
          ? 'Microphone permission denied. Allow it in your browser settings.'
          : `Could not open the microphone: ${err?.message ?? err}`,
      );
      setState('error');
      return;
    }

    streamRef.current = stream;

    // Live input level, so the button visibly responds to your voice — without
    // it there is no way to tell a working mic from a muted one.
    try {
      const ctx = new AudioContext();
      audioCtxRef.current = ctx;
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      ctx.createMediaStreamSource(stream).connect(analyser);
      const buf = new Uint8Array(analyser.frequencyBinCount);
      const tick = () => {
        analyser.getByteTimeDomainData(buf);
        let peak = 0;
        for (let i = 0; i < buf.length; i++) {
          peak = Math.max(peak, Math.abs(buf[i] - 128) / 128);
        }
        setLevel(peak);
        rafRef.current = requestAnimationFrame(tick);
      };
      tick();
    } catch {
      /* metering is a nicety; recording still works without it */
    }

    const { mime, ext } = pickMime();
    const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    recorderRef.current = rec;
    chunksRef.current = [];

    rec.ondataavailable = (e) => {
      if (e.data.size) chunksRef.current.push(e.data);
    };

    rec.onstop = async () => {
      const blob = new Blob(chunksRef.current, { type: mime || 'audio/webm' });
      cleanup();

      // Anything this short is a mis-click, not speech.
      if (blob.size < 1200) {
        setState('idle');
        return;
      }

      setState('transcribing');
      try {
        const fd = new FormData();
        fd.append('file', blob, `voice.${ext}`);
        const res = await fetch('/api/transcribe', { method: 'POST', body: fd });
        const data = await res.json();
        if (!res.ok) throw new Error(data?.detail ?? data?.error ?? 'transcription failed');

        const text = (data.text ?? '').trim();
        if (text) onText(text);
        else setError('Nothing was picked up — try again a bit closer to the mic.');
        setState(text ? 'idle' : 'error');
      } catch (err: any) {
        setError(err?.message ?? 'Transcription failed.');
        setState('error');
      }
    };

    rec.start();
    setState('recording');
  }, [cleanup, onText, supported]);

  const toggle = useCallback(() => {
    if (state === 'recording') stop();
    else if (state !== 'transcribing') start();
  }, [state, start, stop]);

  return { state, error, level, supported, start, stop, toggle, clearError: () => setError(null) };
}
