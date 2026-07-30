/**
 * DataState — the shared loading / error / empty / unmeasured / ready
 * contract (#889, refs #883).
 *
 * Renders exactly one branch for a given `DataState` (lib/data-state.ts) and
 * — this is the load-bearing part — only the `'ready'` branch renders
 * `children`. A caller cannot pass `state={{ status: 'unmeasured', reason }}`
 * and still have its "real" content (where a fabricated 0 or blank would
 * hide) show up: the switch below never invokes `children` for anything but
 * `'ready'`. That is what makes rendering a zero for an unmeasured metric
 * awkward — the component structurally does not offer that path — rather
 * than merely documenting that it shouldn't happen.
 *
 * Each non-ready branch is deliberately distinct by more than colour:
 * loading uses a spinner/skeleton + "Loading" `sr-only` text, error uses a
 * `role="alert"` triangle icon + retry button, empty uses a neutral
 * title/description, and unmeasured uses a dashed-outline gauge icon plus an
 * explicit "Unmeasured" text badge — never just a colour swap — so the
 * distinction survives for colourblind users and screen readers alike.
 *
 * @example
 * // A panel backed by a fetch with a `measured` API response (#883)
 * <DataState
 *   state={deriveMeasuredDataState(loading, error, trend, (v) => v.length === 0)}
 *   onRetry={refetch}
 *   empty={{ title: 'No trend data yet' }}
 * >
 *   <TrendChart points={trend.value} />
 * </DataState>
 *
 * // The /alerts class of bug: loading must be checked before "empty"
 * <DataState
 *   state={deriveListDataState({ loading, error, items: activeAlerts })}
 *   empty={{ title: 'All clear — no active alerts', description: '…' }}
 * >
 *   <ActiveAlertsList alerts={activeAlerts} />
 * </DataState>
 */

'use client';

import React from 'react';
import { EmptyState, type EmptyStateProps } from './EmptyState';
import { ErrorState } from './ErrorState';
import { LoadingState, type LoadingVariant } from './LoadingState';
import type { DataState as DataStateValue } from '@/lib/data-state';

export type { DataStateValue };

const UnmeasuredIcon: React.FC = () => (
  <svg
    aria-hidden="true"
    width="40"
    height="40"
    viewBox="0 0 40 40"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
  >
    <circle
      cx="20"
      cy="20"
      r="18"
      stroke="var(--text-tertiary)"
      strokeWidth="2"
      strokeDasharray="4 3"
    />
    <path
      d="M14.5 16.5a5.5 5.5 0 1 1 7.7 5c-1.3.75-2.2 1.7-2.2 3.25"
      stroke="var(--text-tertiary)"
      strokeWidth="2.2"
      strokeLinecap="round"
    />
    <circle cx="20" cy="28.5" r="1.5" fill="var(--text-tertiary)" />
  </svg>
);

export interface UnmeasuredStateProps {
  /** Required — why there is no data source. Never render a bare "Unmeasured" with no explanation. */
  reason: string;
  /** Heading text. Defaults to "Not measured". */
  title?: string;
  className?: string;
}

/**
 * UnmeasuredState — "no data source", not "empty" and not "error". Always
 * pairs a non-colour "Unmeasured" badge with the reason text so the state
 * reads correctly in monochrome, for colourblind users, and to a screen
 * reader (`role="status"`, not `role="alert"` — this is not a failure).
 */
export const UnmeasuredState: React.FC<UnmeasuredStateProps> = ({
  reason,
  title = 'Not measured',
  className = '',
}) => {
  return (
    <div
      role="status"
      className={[
        'flex flex-col items-center justify-center text-center',
        'py-12 px-6 gap-3',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <UnmeasuredIcon />

      <div className="flex items-center gap-2">
        <span
          className="px-2 py-0.5 rounded-full border border-[var(--border-subtle)] text-[var(--text-tertiary)] uppercase tracking-wide font-medium"
          style={{ fontSize: '0.75rem' }}
        >
          Unmeasured
        </span>
        <h3
          className="font-medium text-[var(--text-primary)]"
          style={{ fontSize: '1.125rem' }}
        >
          {title}
        </h3>
      </div>

      <p
        className="text-[var(--text-secondary)] max-w-sm"
        style={{ fontSize: '0.875rem', lineHeight: '1.5' }}
      >
        {reason}
      </p>
    </div>
  );
};

export interface DataStateProps {
  state: DataStateValue;
  /** Retry handler for the error branch. Omitted -> no retry button (matches ErrorState). */
  onRetry?: () => void;
  /** Custom loading content. Defaults to a 3-row skeleton. */
  loading?: React.ReactNode;
  loadingVariant?: LoadingVariant;
  /** Content for the empty branch — required fields mirror EmptyState. */
  empty?: Pick<EmptyStateProps, 'title' | 'description' | 'icon' | 'action'>;
  /** Heading for the unmeasured branch. Defaults to "Not measured". */
  unmeasuredTitle?: string;
  className?: string;
  /** Rendered only when state.status === 'ready'. */
  children: React.ReactNode;
}

/**
 * DataStateView — pick exactly one branch for the given state. See the
 * module doc comment above for why `children` only renders for `'ready'`.
 */
export const DataState: React.FC<DataStateProps> = ({
  state,
  onRetry,
  loading,
  loadingVariant = 'skeleton',
  empty,
  unmeasuredTitle,
  className = '',
  children,
}) => {
  switch (state.status) {
    case 'loading':
      return (
        <>
          {loading ?? (
            <LoadingState variant={loadingVariant} rows={3} height={64} className={className} />
          )}
        </>
      );
    case 'error':
      return <ErrorState message={state.message} onRetry={onRetry} className={className} />;
    case 'empty':
      return (
        <EmptyState
          title={empty?.title ?? 'No data'}
          description={empty?.description}
          icon={empty?.icon}
          action={empty?.action}
          className={className}
        />
      );
    case 'unmeasured':
      return <UnmeasuredState reason={state.reason} title={unmeasuredTitle} className={className} />;
    case 'ready':
      return <>{children}</>;
    default: {
      // Exhaustiveness check: a new DataState variant must be handled above.
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
};
