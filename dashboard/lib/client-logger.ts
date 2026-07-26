/**
 * Client-safe logging (#380).
 *
 * `lib/logger.ts` is the server-side structured logger (request context,
 * log levels via LOG_LEVEL). This module is for browser/client components:
 *
 *  - debug/info: development-only. Silenced in production builds unless
 *    NEXT_PUBLIC_DEBUG_LOGS=true is set, so debugging statements never
 *    pollute the production console or leak internal behavior.
 *  - warn/error: always emitted — these are genuine failure signals needed
 *    for production monitoring.
 *
 * The gate is evaluated at call time so tests and runtime flag flips take
 * effect without a rebuild.
 */

function debugEnabled(): boolean {
  return (
    process.env.NODE_ENV !== 'production' ||
    process.env.NEXT_PUBLIC_DEBUG_LOGS === 'true'
  );
}

export const clientLogger = {
  debug(...args: unknown[]): void {
    if (debugEnabled()) console.log(...args);
  },

  info(...args: unknown[]): void {
    if (debugEnabled()) console.info(...args);
  },

  warn(...args: unknown[]): void {
    console.warn(...args);
  },

  error(...args: unknown[]): void {
    console.error(...args);
  },
};
