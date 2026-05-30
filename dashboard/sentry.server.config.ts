/**
 * Sentry server-side instrumentation (Node.js runtime, RSC, Route Handlers)
 * Loaded automatically by @sentry/nextjs via next.config withSentryConfig.
 *
 * If SENTRY_DSN is unset, init() no-ops — local dev is unaffected.
 */
import * as Sentry from '@sentry/nextjs';

const SENSITIVE_KEY_RE =
  /^(Authorization|api[_-]?key|agent[_-]?key|password|DATABASE_URL)$/i;
const XDC_TOKEN_RE = /xdc_[a-f0-9]+/gi;

Sentry.init({
  dsn: process.env.SENTRY_DSN,

  enabled: !!process.env.SENTRY_DSN,

  release: process.env.NEXT_PUBLIC_BUILD_SHA,

  sampleRate: 1.0,

  // Capture 10 % of server traces; can be bumped once you validate cardinality
  tracesSampleRate: parseFloat(process.env.SENTRY_TRACES_SAMPLE_RATE ?? '0.1'),

  beforeSend(event) {
    return scrubEvent(event);
  },

  initialScope: {
    tags: {
      network: process.env.NEXT_PUBLIC_NETWORK ?? 'unknown',
    },
  },
});

// ---------------------------------------------------------------------------
// Scrubbing helpers (shared logic — kept in each config to avoid
// cross-config import chains that Sentry's bundler shims don't support)
// ---------------------------------------------------------------------------

function scrubValue(v: string): string {
  return v.replace(XDC_TOKEN_RE, '[xdc_token]');
}

function scrubObject(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(obj).map(([k, v]) => {
      if (SENSITIVE_KEY_RE.test(k)) return [k, '[Filtered]'];
      if (typeof v === 'string') return [k, scrubValue(v)];
      if (v && typeof v === 'object' && !Array.isArray(v))
        return [k, scrubObject(v as Record<string, unknown>)];
      return [k, v];
    })
  );
}

function scrubEvent(event: Sentry.ErrorEvent): Sentry.ErrorEvent {
  if (event.request?.headers) {
    event.request.headers = scrubObject(
      event.request.headers as Record<string, unknown>
    ) as typeof event.request.headers;
  }
  if (event.extra) {
    event.extra = scrubObject(event.extra as Record<string, unknown>);
  }
  return event;
}
