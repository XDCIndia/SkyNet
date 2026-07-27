'use client';

/**
 * ErrorBoundary — contains render-time crashes to a single panel (#160).
 *
 * Wrap any async API-driven panel so a rendering bug degrades that panel to
 * a recovery card instead of crashing the whole page. Uses the shared
 * ErrorState UI and offers a retry that resets the boundary and re-mounts
 * the children.
 *
 * Also recovers from ChunkLoadError (#776) — a stale client requesting a
 * static chunk that no longer exists after a deploy replaced `.next/static`.
 * Rather than showing the dead "Something went wrong" screen, a chunk-load
 * failure triggers a single, sessionStorage-guarded page reload so the
 * client picks up the current build. If that reload doesn't fix it (a
 * genuinely broken deploy, not a stale-client blip), the guard prevents a
 * second reload and falls through to the normal fallback UI.
 */

import React from 'react';
import { ErrorState } from './ui/ErrorState';

/** sessionStorage key guarding against a reload loop. Exported for tests. */
export const CHUNK_RELOAD_FLAG = 'skynet.chunk-error-reload';

/** Matches both webpack's and Next.js's ChunkLoadError variants. */
const CHUNK_ERROR_MESSAGE_PATTERN =
  /ChunkLoadError|Loading chunk [\d]+ failed|Failed to fetch dynamically imported module/i;

/** True when `error` looks like a stale-chunk failure from webpack/Next.js. */
export function isChunkLoadError(error: Error): boolean {
  if (!error) return false;
  if (error.name === 'ChunkLoadError') return true;
  return CHUNK_ERROR_MESSAGE_PATTERN.test(error.message ?? '');
}

function getSessionStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage ?? null;
  } catch {
    // Some browsers throw synchronously accessing sessionStorage (e.g.
    // privacy mode). Treat it the same as "not available".
    return null;
  }
}

/** Has a chunk-error reload already been attempted this session? */
function hasChunkReloadFlag(): boolean {
  const storage = getSessionStorage();
  if (!storage) return false;
  try {
    return storage.getItem(CHUNK_RELOAD_FLAG) === '1';
  } catch {
    return false;
  }
}

/**
 * Marks the reload as attempted and reloads the page. No-op (returns
 * false) outside the browser or if sessionStorage is unavailable, so
 * callers never assume a reload happened when it couldn't have.
 */
function triggerChunkReload(): boolean {
  if (typeof window === 'undefined') return false;
  const storage = getSessionStorage();
  try {
    storage?.setItem(CHUNK_RELOAD_FLAG, '1');
  } catch {
    /* ignore — best-effort guard */
  }
  window.location.reload();
  return true;
}

/**
 * Public helper for other error boundaries (e.g. app/error.tsx, the
 * Next.js App Router route-level boundary): if `error` is a chunk-load
 * failure and a reload hasn't already been attempted this session,
 * triggers exactly one reload and returns true. Otherwise a no-op that
 * returns false — including when a previous reload already ran, so
 * callers never loop.
 */
export function reloadOnceForChunkError(error: Error): boolean {
  if (!isChunkLoadError(error)) return false;
  if (hasChunkReloadFlag()) return false;
  return triggerChunkReload();
}

/** Clears the reload guard. Safe to call on every healthy mount. */
function clearChunkReloadFlag(): void {
  const storage = getSessionStorage();
  try {
    storage?.removeItem(CHUNK_RELOAD_FLAG);
  } catch {
    /* ignore */
  }
}

interface ErrorBoundaryProps {
  children?: React.ReactNode;
  /** Label for the contained section, used in the fallback heading. */
  section?: string;
  /** Optional custom fallback; receives the caught error and a reset fn. */
  fallback?: (error: Error, reset: () => void) => React.ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
  /**
   * True when the caught error is a chunk-load failure that hasn't already
   * triggered a reload this session — i.e. we're about to self-heal rather
   * than show the dead fallback screen.
   */
  reloading: boolean;
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null, reloading: false };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error, reloading: isChunkLoadError(error) && !hasChunkReloadFlag() };
  }

  componentDidMount(): void {
    // Only clear the guard on a genuinely healthy mount. If this instance
    // mounted directly into the error state (a chunk error thrown during
    // the initial render), leave the flag alone — componentDidCatch below
    // is the one deciding whether to reload.
    if (this.state.error === null) {
      clearChunkReloadFlag();
    }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error(`[ErrorBoundary${this.props.section ? `: ${this.props.section}` : ''}]`, error, info.componentStack);

    reloadOnceForChunkError(error);
  }

  private reset = (): void => {
    this.setState({ error: null, reloading: false });
  };

  render(): React.ReactNode {
    const { error, reloading } = this.state;
    if (error) {
      if (reloading) {
        // A reload is already in flight (or about to be, in an SSR/test
        // context without a real `window`). Keep this deliberately quiet —
        // no "Something went wrong" messaging that would just flash and
        // disappear.
        return (
          <div className="card-xdc">
            <ErrorState title="Reloading…" message="Recovering from an outdated app version." />
          </div>
        );
      }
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
