/**
 * Button — accessible, token-only button primitive.
 *
 * @example
 * // Primary action
 * <Button variant="primary" size="md" onClick={handleSubmit}>Save</Button>
 *
 * // Destructive with loading state
 * <Button variant="destructive" size="sm" loading={isDeleting}>Delete node</Button>
 *
 * // Ghost link-style
 * <Button variant="ghost" size="lg">Cancel</Button>
 */

'use client';

import React, { ButtonHTMLAttributes, forwardRef } from 'react';

export type ButtonVariant = 'primary' | 'secondary' | 'destructive' | 'ghost';
export type ButtonSize = 'sm' | 'md' | 'lg';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** When true: renders inline spinner, sets aria-busy, disables interaction. */
  loading?: boolean;
}

const VARIANT_STYLES: Record<ButtonVariant, string> = {
  primary: [
    'bg-[var(--accent-blue)] text-white',
    'border border-[var(--accent-blue)]',
    'hover:opacity-90 hover:-translate-y-px hover:shadow-[var(--shadow-md)]',
    'active:opacity-100 active:translate-y-0',
    'disabled:opacity-50 disabled:cursor-not-allowed',
  ].join(' '),
  secondary: [
    'bg-[var(--bg-card)] text-[var(--text-primary)]',
    'border border-[var(--border-card)]',
    'hover:bg-[var(--bg-card-hover)] hover:border-[var(--accent-blue)] hover:-translate-y-px',
    'active:translate-y-0',
    'disabled:opacity-50 disabled:cursor-not-allowed',
  ].join(' '),
  destructive: [
    'bg-[var(--critical)] text-white',
    'border border-[var(--critical)]',
    'hover:opacity-90 hover:-translate-y-px hover:shadow-[var(--shadow-md)]',
    'active:opacity-100 active:translate-y-0',
    'disabled:opacity-50 disabled:cursor-not-allowed',
  ].join(' '),
  ghost: [
    'bg-transparent text-[var(--text-secondary)]',
    'border border-transparent',
    'hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] hover:border-[var(--border-subtle)]',
    'active:bg-[var(--bg-active)]',
    'disabled:opacity-50 disabled:cursor-not-allowed',
  ].join(' '),
};

const SIZE_STYLES: Record<ButtonSize, string> = {
  sm: 'px-3 py-1.5 text-xs rounded gap-1.5',
  md: 'px-4 py-2 text-sm rounded-md gap-2 min-h-[44px] min-w-[44px]',
  lg: 'px-6 py-3 text-base rounded-lg gap-2 min-h-[44px] min-w-[44px]',
};

const Spinner: React.FC = () => (
  <svg
    aria-hidden="true"
    className="animate-spin shrink-0"
    width="14"
    height="14"
    viewBox="0 0 14 14"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
  >
    <circle
      cx="7"
      cy="7"
      r="5.5"
      stroke="currentColor"
      strokeOpacity="0.3"
      strokeWidth="2"
    />
    <path
      d="M7 1.5A5.5 5.5 0 0 1 12.5 7"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
    />
  </svg>
);

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  (
    {
      variant = 'primary',
      size = 'md',
      loading = false,
      disabled,
      children,
      className = '',
      type = 'button',
      ...rest
    },
    ref
  ) => {
    const isDisabled = disabled || loading;

    return (
      <button
        ref={ref}
        // eslint-disable-next-line react/button-has-type
        type={type}
        disabled={isDisabled}
        aria-busy={loading ? 'true' : undefined}
        aria-disabled={isDisabled ? 'true' : undefined}
        className={[
          'inline-flex items-center justify-center font-medium',
          'transition-all duration-150 ease-out',
          'select-none whitespace-nowrap',
          VARIANT_STYLES[variant],
          SIZE_STYLES[size],
          className,
        ]
          .filter(Boolean)
          .join(' ')}
        {...rest}
      >
        {loading && <Spinner />}
        {children}
      </button>
    );
  }
);

Button.displayName = 'Button';
