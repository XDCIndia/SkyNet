'use client';

import { useState, useEffect } from 'react';

/**
 * Returns true only after `delay` ms have elapsed with loading still true.
 * Prevents skeleton flash on fast connections — skeleton only appears when
 * the fetch is genuinely slow (default 150 ms).
 */
export function useDelayedLoading(loading: boolean, delay = 150): boolean {
  const [showSkeleton, setShowSkeleton] = useState(false);

  useEffect(() => {
    if (!loading) {
      setShowSkeleton(false);
      return;
    }

    const timer = setTimeout(() => {
      if (loading) setShowSkeleton(true);
    }, delay);

    return () => clearTimeout(timer);
  }, [loading, delay]);

  return showSkeleton;
}
