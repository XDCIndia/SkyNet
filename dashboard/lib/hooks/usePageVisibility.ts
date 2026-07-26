'use client';

import { useEffect, useState } from 'react';

/**
 * Returns whether the page/tab is currently visible.
 * Safe during SSR: reports `true` when `document` is undefined and updates
 * on the client once mounted, then tracks `visibilitychange` events.
 */
export function usePageVisibility(): boolean {
  const [visible, setVisible] = useState(
    typeof document !== 'undefined' ? !document.hidden : true
  );

  useEffect(() => {
    const handler = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', handler);
    return () => document.removeEventListener('visibilitychange', handler);
  }, []);

  return visible;
}
