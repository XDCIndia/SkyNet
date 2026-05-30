/**
 * Sentry client-side instrumentation (browser / App Router client components)
 * Loaded automatically by @sentry/nextjs via next.config instrumentation hook.
 *
 * If NEXT_PUBLIC_SENTRY_DSN is unset, init() no-ops — local dev is unaffected.
 */
import * as Sentry from '@sentry/nextjs';

const SENSITIVE_KEY_RE =
  /^(Authorization|api[_-]?key|agent[_-]?key|password|DATABASE_URL)$/i;
const XDC_TOKEN_RE = /xdc_[a-f0-9]+/gi;

Sentry.init({
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,

  // Only emit events when a DSN is present
  enabled: !!process.env.NEXT_PUBLIC_SENTRY_DSN,

  // Attach build SHA as release
  release: process.env.NEXT_PUBLIC_BUILD_SHA,

  // Sample 100 % of errors; tune down for high-traffic paths
  sampleRate: 1.0,

  // No performance tracing on the client to keep it lightweight
  tracesSampleRate: 0,

  beforeSend(event) {
    return scrubEvent(event);
  },
});

// ---------------------------------------------------------------------------
// Scrubbing helpers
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
  // Scrub request headers
  if (event.request?.headers) {
    event.request.headers = scrubObject(
      event.request.headers as Record<string, unknown>
    ) as typeof event.request.headers;
  }
  // Scrub extra context
  if (event.extra) {
    event.extra = scrubObject(event.extra as Record<string, unknown>);
  }
  return event;
}
