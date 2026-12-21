import { useCallback, useEffect, useRef } from 'react';
import { advanceReplayCursorOffset, type ReplaySpeedMultiplier } from './replayHelpers.js';

export interface UseReplayPlaybackLoopParams {
  /** Whether the replay loop is currently active (replay open, available, playing, unblocked, and non-empty). */
  readonly active: boolean;
  readonly speed: ReplaySpeedMultiplier;
  readonly onAdvance: (updater: (previousOffsetMinute: number) => number) => void;
}

/**
 * Manages the `requestAnimationFrame` playback loop for the Last-Week Visual Flight Replay.
 *
 * Invariant: whenever `active` becomes `false` (pause, close, modal/workspace open, or unmount),
 * or when the returned `stopImmediately` helper is invoked directly from a Pause/Close click
 * handler, any scheduled frame is immediately cancelled via `window.cancelAnimationFrame` and a
 * ref guard prevents late callbacks from scheduling another tick.
 */
export function useReplayPlaybackLoop({
  active,
  speed,
  onAdvance,
}: UseReplayPlaybackLoopParams): () => void {
  const rafIdRef = useRef<number>(0);
  const pausedRef = useRef<boolean>(true);
  const onAdvanceRef = useRef(onAdvance);

  useEffect(() => {
    onAdvanceRef.current = onAdvance;
  }, [onAdvance]);

  const stopImmediately = useCallback(() => {
    pausedRef.current = true;
    if (rafIdRef.current !== 0) {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = 0;
    }
  }, []);

  useEffect(() => {
    if (!active) {
      stopImmediately();
      return;
    }

    pausedRef.current = false;
    let lastTs = performance.now();

    const tick = (now: number) => {
      if (pausedRef.current) {
        rafIdRef.current = 0;
        return;
      }
      const dtSec = Math.max(0, (now - lastTs) / 1000);
      lastTs = now;
      onAdvanceRef.current((prev) => advanceReplayCursorOffset(prev, dtSec, speed));
      rafIdRef.current = window.requestAnimationFrame(tick);
    };

    rafIdRef.current = window.requestAnimationFrame(tick);
    return () => {
      stopImmediately();
    };
  }, [active, speed, stopImmediately]);

  return stopImmediately;
}
