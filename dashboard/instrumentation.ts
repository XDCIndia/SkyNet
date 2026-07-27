/**
 * Next.js instrumentation hook — loaded once per server process.
 * Routes Sentry initialisation to the correct config for each runtime.
 * See: https://nextjs.org/docs/app/building-your-application/optimizing/instrumentation
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    await import('./sentry.server.config');
    // #412's upgrade scheduler is intentionally NOT started here yet.
    // Importing ./lib/scheduler from the instrumentation hook pulls lib/metrics
    // into a second webpack runtime. lib/metrics keeps its Registry on
    // globalThis but constructs each Histogram/Counter at module scope, so the
    // second evaluation throws
    //   "A metric with the name skynet_http_request_duration_ms has already
    //    been registered"
    // and every route then 500s. Re-enable once lib/metrics reuses already
    // registered metrics instead of unconditionally constructing them.
  }

  if (process.env.NEXT_RUNTIME === 'edge') {
    await import('./sentry.edge.config');
  }
}
