'use client';

/**
 * ErrorDisplay — reusable recovery UI for API failures (#160).
 *
 * Panels used to swallow fetch failures in bare `catch {}` blocks, leaving
 * users on infinite skeletons or vague "unavailable" text. ErrorDisplay takes
 * whatever the fetch threw (an {@link ApiErrorState}, an `ApiRequestError`,
 * a raw network `TypeError`, or a string), classifies it via
 * `lib/api-client`, and renders a differentiated message — network, auth,
 * timeout, rate-limit and server errors each get their own title and icon —
 * plus a retry action for recoverable failures.
 *
 * @example
 * // Full-card error with retry
 * <ErrorDisplay error={error} onRetry={load} />
 *
 * // Compact single-row variant for dense panels
 * <ErrorDisplay error={error} compact onRetry={load} hint="Retrying automatically." />
 */

import React from 'react';
import {
  WifiOff,
  Lock,
  Clock,
  ServerCrash,
  Gauge,
  AlertTriangle,
  RefreshCw,
} from 'lucide-react';
import { Button } from './ui/Button';
import { errorStateFromException, type ApiErrorState } from '@/lib/api-client';

export interface ErrorDisplayProps {
  /** Anything a fetch can produce: ApiErrorState, ApiRequestError, Error, string. */
  error: unknown;
  /** Heading override; defaults to a category-specific title. */
  title?: string;
  /** Retry handler. Hidden automatically for non-retryable errors (e.g. auth). */
  onRetry?: () => void;
  /** Label for the retry action. Defaults to "Retry". */
  retryLabel?: string;
  /** Single-row inline layout for dense panels instead of the full card body. */
  compact?: boolean;
  /** Secondary note shown under the message, e.g. "Retrying automatically." */
  hint?: string;
  className?: string;
}

interface CategoryMeta {
  title: string;
  Icon: React.ComponentType<{ className?: string; 'aria-hidden'?: boolean | 'true' | 'false' }>;
}

const CATEGORY_META: Record<string, CategoryMeta> = {
  NETWORK_ERROR: { title: 'Connection problem', Icon: WifiOff },
  AUTH_ERROR: { title: 'Session expired', Icon: Lock },
  TIMEOUT: { title: 'Request timed out', Icon: Clock },
  SERVER_ERROR: { title: 'Server error', Icon: ServerCrash },
  RATE_LIMITED: { title: 'Too many requests', Icon: Gauge },
};

const FALLBACK_META: CategoryMeta = { title: 'Something went wrong', Icon: AlertTriangle };

/** Normalize anything thrown by a fetch into a classified ApiErrorState. */
export function toErrorState(error: unknown): ApiErrorState {
  if (typeof error === 'string') {
    return { message: error, retryable: true };
  }
  // Plain ApiErrorState objects (not Error instances) pass straight through.
  if (
    error !== null &&
    typeof error === 'object' &&
    !(error instanceof Error) &&
    typeof (error as { message?: unknown }).message === 'string'
  ) {
    const state = error as ApiErrorState;
    return { message: state.message, code: state.code, retryable: state.retryable };
  }
  return errorStateFromException(error);
}

export function ErrorDisplay({
  error,
  title,
  onRetry,
  retryLabel = 'Retry',
  compact = false,
  hint,
  className = '',
}: ErrorDisplayProps) {
  const state = toErrorState(error);
  const meta = (state.code && CATEGORY_META[state.code]) || FALLBACK_META;
  const heading = title ?? meta.title;
  const { Icon } = meta;
  const showRetry = Boolean(onRetry) && state.retryable !== false;

  if (compact) {
    return (
      <div
        role="alert"
        className={[
          'flex items-center justify-between gap-2 text-xs text-[var(--text-muted)]',
          className,
        ]
          .filter(Boolean)
          .join(' ')}
      >
        <span className="flex items-center gap-1.5 min-w-0">
          <Icon aria-hidden className="w-3.5 h-3.5 shrink-0 text-[var(--critical)]" />
          <span className="truncate" title={state.message}>
            {state.message}
          </span>
        </span>
        <span className="flex items-center gap-2 shrink-0">
          {hint && <span className="text-[var(--text-dimmed)]">{hint}</span>}
          {showRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="flex items-center gap-1 px-2 py-1 rounded-xl bg-[var(--bg-hover)] hover:bg-[var(--bg-input)] border border-[var(--border-input)] transition-colors"
            >
              <RefreshCw aria-hidden className="w-3 h-3" />
              {retryLabel}
            </button>
          )}
        </span>
      </div>
    );
  }

  return (
    <div
      role="alert"
      className={[
        'flex flex-col items-center justify-center text-center',
        'py-12 px-6 gap-4',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <Icon aria-hidden className="w-10 h-10 text-[var(--critical)]" />
      <h3 className="font-medium text-[var(--text-primary)]" style={{ fontSize: '1.125rem' }}>
        {heading}
      </h3>
      <p
        className="text-[var(--text-secondary)] max-w-sm"
        style={{ fontSize: '0.875rem', lineHeight: '1.5' }}
      >
        {state.message}
      </p>
      {hint && <p className="text-xs text-[var(--text-muted)]">{hint}</p>}
      {showRetry && (
        <Button variant="secondary" size="md" onClick={onRetry}>
          {retryLabel}
        </Button>
      )}
    </div>
  );
}

export default ErrorDisplay;
