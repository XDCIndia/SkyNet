'use client';

/**
 * Global route-level error boundary (#378)
 *
 * Next.js App Router convention: catches unhandled render errors in every
 * route segment below the root layout, reports them to Sentry, and shows a
 * recovery UI instead of crashing the whole page. `reset()` re-renders the
 * failed segment without a full reload.
 */

import { useEffect } from 'react';
import * as Sentry from '@sentry/nextjs';
import { ErrorFallback } from '@/components/ErrorFallback';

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
  }, [error]);

  return <ErrorFallback error={error} digest={error.digest} onReset={reset} />;
}
