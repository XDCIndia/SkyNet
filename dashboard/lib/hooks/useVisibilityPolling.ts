'use client';

import { useEffect } from 'react';

/**
 * Minimal slice of `Document` needed by the poller — keeps
 * `startVisibilityPolling` unit-testable in a Node (non-DOM) environment.
 */
export interface VisibilitySource {
  hidden: boolean;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
}

/**
 * Starts polling `callback` every `intervalMs`, skipping ticks while the
 * browser tab is hidden (Page Visibility API). Fires an immediate refresh
 * when the tab becomes visible again so data does not go stale.
 * Returns a stop function. Exported separately from the hook so it can be
 * unit-tested without React.
 */
export function startVisibilityPolling(
  callback: () => void,
  intervalMs: number,
  doc: VisibilitySource = document,
): () => void {
  callback();

  const tick = () => {
    if (!doc.hidden) callback();
  };
  const onVisibilityChange = () => {
    if (!doc.hidden) callback();
  };

  const timer = setInterval(tick, intervalMs);
  doc.addEventListener('visibilitychange', onVisibilityChange);

  return () => {
    clearInterval(timer);
    doc.removeEventListener('visibilitychange', onVisibilityChange);
  };
}

/**
 * Polls `callback` every `intervalMs` while the tab is visible.
 * Pauses polling when the tab is hidden and refreshes immediately when the
 * user returns to the tab. `callback` should be stable (e.g. `useCallback`).
 */
export function useVisibilityPolling(callback: () => void, intervalMs: number): void {
  useEffect(() => {
    const stop = startVisibilityPolling(callback, intervalMs);
    return stop;
  }, [callback, intervalMs]);
}
