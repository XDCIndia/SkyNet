/**
 * ErrorState — accessible error display with optional retry action.
 *
 * @example
 * // Basic error
 * <ErrorState message="Failed to load node data." />
 *
 * // With retry
 * <ErrorState
 *   title="Connection failed"
 *   message="Could not reach the XDC RPC endpoint."
 *   onRetry={() => void refetch()}
 * />
 */

'use client';

import React from 'react';
import { Button } from './Button';

export interface ErrorStateProps {
  /** Heading text. Defaults to "Something went wrong". */
  title?: string;
  /** Required body message describing what failed. */
  message: string;
  /** If provided, renders a Retry button that calls this handler. */
  onRetry?: () => void;
  className?: string;
}

const ErrorIcon: React.FC = () => (
  <svg
    aria-hidden="true"
    width="40"
    height="40"
    viewBox="0 0 40 40"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
  >
    <circle cx="20" cy="20" r="18" stroke="var(--critical)" strokeWidth="2" />
    <path
      d="M20 12v10"
      stroke="var(--critical)"
      strokeWidth="2.5"
      strokeLinecap="round"
    />
    <circle cx="20" cy="28" r="1.5" fill="var(--critical)" />
  </svg>
);

export const ErrorState: React.FC<ErrorStateProps> = ({
  title = 'Something went wrong',
  message,
  onRetry,
  className = '',
}) => {
  return (
    <div
      role="alert"
      className={[
        'workspace-state flex flex-col items-center justify-center text-center',
        'py-12 px-6 gap-4',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <ErrorIcon />

      <h3
        className="font-medium text-[var(--text-primary)]"
        style={{ fontSize: '1.125rem' }}
      >
        {title}
      </h3>

      <p
        className="text-[var(--text-secondary)] max-w-sm"
        style={{ fontSize: '0.875rem', lineHeight: '1.5' }}
      >
        {message}
      </p>

      {onRetry && (
        <Button variant="secondary" size="md" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
};
