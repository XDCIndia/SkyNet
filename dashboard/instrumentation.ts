/**
 * Next.js instrumentation hook — loaded once per server process.
 * Routes Sentry initialisation to the correct config for each runtime.
 * See: https://nextjs.org/docs/app/building-your-application/optimizing/instrumentation
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    await import('./sentry.server.config');
    const { startUpgradeScheduler } = await import('./lib/scheduler');
    startUpgradeScheduler();
  }

  if (process.env.NEXT_RUNTIME === 'edge') {
    await import('./sentry.edge.config');
  }
}
