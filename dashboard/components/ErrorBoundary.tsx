'use client';

/**
 * ErrorBoundary — contains render-time crashes to a single panel (#160).
 *
 * Wrap any async API-driven panel so a rendering bug degrades that panel to
 * a recovery card instead of crashing the whole page. Uses the shared
 * ErrorState UI and offers a retry that resets the boundary and re-mounts
 * the children.
 */

import React from 'react';
import { ErrorState } from './ui/ErrorState';

interface ErrorBoundaryProps {
  children?: React.ReactNode;
  /** Label for the contained section, used in the fallback heading. */
  section?: string;
  /** Optional custom fallback; receives the caught error and a reset fn. */
  fallback?: (error: Error, reset: () => void) => React.ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    // eslint-disable-next-line no-console
    console.error(`[ErrorBoundary${this.props.section ? `: ${this.props.section}` : ''}]`, error, info.componentStack);
  }

  private reset = (): void => {
    this.setState({ error: null });
  };

  render(): React.ReactNode {
    const { error } = this.state;
    if (error) {
      if (this.props.fallback) {
        return this.props.fallback(error, this.reset);
      }
      return (
        <div className="card-xdc">
          <ErrorState
            title={this.props.section ? `${this.props.section} failed to load` : 'Something went wrong'}
            message="This panel crashed unexpectedly. Your data is safe — try reloading it."
            onRetry={this.reset}
          />
        </div>
      );
    }
    return this.props.children;
  }
}
