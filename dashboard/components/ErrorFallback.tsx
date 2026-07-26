'use client';

/**
 * ErrorFallback — user-friendly recovery screen for React errors (#378)
 *
 * Shared presentational fallback rendered by the global error boundary
 * (app/error.tsx). Presentational only — error reporting happens in the
 * boundary itself. Kept hook-free so it can render in any recovery state.
 */

import React from 'react';

interface ErrorFallbackProps {
  /** The caught error. Message is only surfaced in development. */
  error?: Error | null;
  /** Next.js error digest (correlates with server-side logs). */
  digest?: string;
  /** Optional recovery handler (segment reset / page reload). */
  onReset?: () => void;
}

export function ErrorFallback({ error, digest, onReset }: ErrorFallbackProps) {
  return (
    <div className="min-h-[60vh] flex items-center justify-center p-6">
      <div className="max-w-md w-full p-8 rounded-xl border bg-[var(--bg-card)] border-[var(--border-subtle)] text-center space-y-4">
        <div className="text-2xl" aria-hidden="true">
          ⚠️
        </div>
        <h2 className="text-base font-medium text-[var(--text-primary)]">Something went wrong</h2>
        <p className="text-sm text-[var(--text-secondary)]">
          An unexpected error occurred while rendering this page. The issue has
          been reported automatically.
        </p>
        {process.env.NODE_ENV === 'development' && error && (
          <pre className="text-left text-xs text-red-400 bg-black/40 rounded-xl p-3 overflow-auto max-h-40">
            {error.message}
          </pre>
        )}
        {digest && (
          <p className="text-xs text-[var(--text-tertiary)] font-mono">Error ID: {digest}</p>
        )}
        {onReset && (
          <button
            type="button"
            onClick={onReset}
            className="px-4 py-2 rounded-xl bg-[var(--accent-blue)] text-[var(--text-primary)] text-sm font-medium hover:opacity-90 transition-opacity"
          >
            Try again
          </button>
        )}
      </div>
    </div>
  );
}
