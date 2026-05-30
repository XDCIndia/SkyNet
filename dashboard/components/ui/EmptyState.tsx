/**
 * EmptyState — centered zero-data prompt with optional icon, description, and CTA.
 *
 * @example
 * // No nodes registered yet
 * <EmptyState
 *   title="No nodes registered yet"
 *   description="Register your first node to start monitoring."
 *   action={{ label: 'Register your first node', onClick: openRegisterModal }}
 * />
 *
 * // With a custom icon
 * <EmptyState
 *   icon={<SearchIcon />}
 *   title="No results found"
 *   description="Try adjusting your filters."
 * />
 */

'use client';

import React from 'react';
import { Button } from './Button';

export interface EmptyStateAction {
  label: string;
  onClick?: () => void;
  href?: string;
}

export interface EmptyStateProps {
  title: string;
  description?: string;
  /** Optional decorative icon. Rendered with aria-hidden automatically. */
  icon?: React.ReactNode;
  action?: EmptyStateAction;
  className?: string;
}

export const EmptyState: React.FC<EmptyStateProps> = ({
  title,
  description,
  icon,
  action,
  className = '',
}) => {
  return (
    <div
      className={[
        'flex flex-col items-center justify-center text-center',
        'py-16 px-6 gap-4',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {icon && (
        <span
          aria-hidden="true"
          className="text-[var(--text-muted)] mb-2"
          style={{ fontSize: '3rem', lineHeight: 1 }}
        >
          {icon}
        </span>
      )}

      <h3
        className="text-[var(--text-primary)] font-semibold"
        style={{ fontSize: '1.125rem' }}
      >
        {title}
      </h3>

      {description && (
        <p
          className="text-[var(--text-secondary)] max-w-sm"
          style={{ fontSize: '0.875rem', lineHeight: '1.5' }}
        >
          {description}
        </p>
      )}

      {action && (
        <div className="mt-2">
          {action.href ? (
            <a href={action.href}>
              <Button variant="primary" size="md">
                {action.label}
              </Button>
            </a>
          ) : (
            <Button variant="primary" size="md" onClick={action.onClick}>
              {action.label}
            </Button>
          )}
        </div>
      )}
    </div>
  );
};
