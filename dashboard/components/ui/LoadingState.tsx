/**
 * LoadingState — spinner or shimmer-skeleton loading indicator.
 *
 * @example
 * // Centered spinner (e.g. full-panel load)
 * <LoadingState variant="spinner" />
 *
 * // Skeleton rows for a table (5 rows, 40px tall each)
 * <LoadingState variant="skeleton" rows={5} height={40} />
 *
 * // Single skeleton rectangle for a card placeholder
 * <LoadingState variant="skeleton" height={120} />
 */

'use client';

import React from 'react';

export type LoadingVariant = 'spinner' | 'skeleton';

export interface LoadingStateProps {
  variant: LoadingVariant;
  /** Height in pixels for each skeleton row (default 20). Ignored for spinner. */
  height?: number;
  /** Number of skeleton rows to render (default 1). Ignored for spinner. */
  rows?: number;
  className?: string;
}

const SpinnerSVG: React.FC = () => (
  <svg
    width="36"
    height="36"
    viewBox="0 0 36 36"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className="animate-spin"
  >
    <circle
      cx="18"
      cy="18"
      r="15"
      stroke="var(--border-subtle)"
      strokeWidth="3"
    />
    <path
      d="M18 3A15 15 0 0 1 33 18"
      stroke="var(--accent-blue)"
      strokeWidth="3"
      strokeLinecap="round"
    />
  </svg>
);

const SkeletonRow: React.FC<{ height: number }> = ({ height }) => (
  <div
    className="rounded overflow-hidden"
    style={{
      height,
      background: `linear-gradient(
        90deg,
        var(--bg-card) 0%,
        var(--bg-card-hover) 50%,
        var(--bg-card) 100%
      )`,
      backgroundSize: '200% 100%',
      animation: 'shimmer 1.4s ease-in-out infinite',
    }}
    aria-hidden="true"
  />
);

export const LoadingState: React.FC<LoadingStateProps> = ({
  variant,
  height = 20,
  rows = 1,
  className = '',
}) => {
  if (variant === 'spinner') {
    return (
      <div
        role="status"
        aria-label="Loading"
        className={[
          'flex items-center justify-center py-12',
          className,
        ]
          .filter(Boolean)
          .join(' ')}
      >
        <SpinnerSVG />
        {/* Visually hidden text for screen readers */}
        <span className="sr-only">Loading…</span>
      </div>
    );
  }

  return (
    <div
      role="status"
      aria-label="Loading"
      className={['flex flex-col gap-2', className].filter(Boolean).join(' ')}
    >
      {Array.from({ length: rows }).map((_, i) => (
        // eslint-disable-next-line react/no-array-index-key
        <SkeletonRow key={i} height={height} />
      ))}
      <span className="sr-only">Loading…</span>
    </div>
  );
};
