/**
 * Sentry edge runtime instrumentation (middleware, edge API routes)
 * Loaded automatically by @sentry/nextjs via next.config withSentryConfig.
 *
 * If SENTRY_DSN is unset, init() no-ops — local dev is unaffected.
 */
import * as Sentry from '@sentry/nextjs';

Sentry.init({
  dsn: process.env.SENTRY_DSN,

  enabled: !!process.env.SENTRY_DSN,

  release: process.env.NEXT_PUBLIC_BUILD_SHA,

  sampleRate: 1.0,

  // Minimal tracing on edge — keep latency budget
  tracesSampleRate: 0,

  initialScope: {
    tags: {
      network: process.env.NEXT_PUBLIC_NETWORK ?? 'unknown',
    },
  },
});
