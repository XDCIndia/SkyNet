'use client';

/**
 * Global route-level error boundary (#378)
 *
 * Next.js App Router convention: catches unhandled render errors in every
 * route segment below the root layout, reports them to Sentry, and shows a
 * recovery UI instead of crashing the whole page. `reset()` re-renders the
 * failed segment without a full reload.
 *
 * ChunkLoadError recovery (#776): a build that replaces `.next/static`
 * while a client still has the previous build's HTML causes exactly this
 * boundary to catch a ChunkLoadError — that's the failure mode #776 is
 * about. Rather than showing the fallback UI, self-heal with a single
 * sessionStorage-guarded reload so the client picks up the current build.
 * If a reload was already attempted this session (a genuinely broken
 * deploy, not a stale-client blip), fall through to the normal fallback.
 */

import { useEffect } from 'react';
import * as Sentry from '@sentry/nextjs';
import { ErrorFallback } from '@/components/ErrorFallback';
import { isChunkLoadError, reloadOnceForChunkError } from '@/components/ErrorBoundary';

export default function Error({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error('[error-boundary] Unhandled render error:', error);
    Sentry.captureException(error);
    reloadOnceForChunkError(error);
  }, [error]);

  if (isChunkLoadError(error)) {
    // Avoid flashing "Something went wrong" while the reload triggered
    // above (or already in flight from a previous pass) takes effect.
    return null;
  }

  return <ErrorFallback error={error} digest={error.digest} onReset={reset} />;
}
