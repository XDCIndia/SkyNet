'use client';

/**
 * ErrorReporter — client-side error capture for the errors inbox (#692).
 *
 * Ships uncaught exceptions and unhandled promise rejections to
 * POST /api/v1/errors, where they are fingerprinted and grouped into the
 * inbox (see lib/error-inbox.ts). sendBeacon keeps reporting non-blocking
 * and unload-safe; failures are swallowed — error reporting must never
 * break the app it reports on.
 *
 * Mount once in app/layout.tsx inside the <body>. Renders nothing.
 */

import { useEffect } from 'react';

/** Cap events per page load so an error loop cannot flood the inbox. */
const MAX_REPORTS_PER_PAGE = 10;
let reportCount = 0;

function reportError(input: { message: string; stack?: string | null; level?: 'error' | 'fatal' }): void {
  if (reportCount >= MAX_REPORTS_PER_PAGE) return;
  reportCount++;

  const payload = JSON.stringify({
    message: input.message.slice(0, 2000),
    stack: input.stack?.slice(0, 10_000) ?? null,
    url: window.location.href,
    level: input.level ?? 'error',
    source: 'dashboard-rum',
  });

  if (navigator.sendBeacon) {
    navigator.sendBeacon('/api/v1/errors', new Blob([payload], { type: 'application/json' }));
  } else {
    fetch('/api/v1/errors', {
      method: 'POST',
      body: payload,
      headers: { 'Content-Type': 'application/json' },
      keepalive: true,
    }).catch(() => {/* swallow — reporting is non-critical */});
  }
}

export function ErrorReporter(): null {
  useEffect(() => {
    const onError = (event: ErrorEvent) => {
      reportError({
        message: event.message || 'Unknown error',
        stack: event.error instanceof Error ? event.error.stack : null,
      });
    };
    const onRejection = (event: PromiseRejectionEvent) => {
      const reason = event.reason;
      reportError({
        message:
          reason instanceof Error
            ? reason.message
            : `Unhandled promise rejection: ${String(reason)}`.slice(0, 500),
        stack: reason instanceof Error ? reason.stack : null,
      });
    };

    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);
    return () => {
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onRejection);
    };
  }, []);

  return null;
}
