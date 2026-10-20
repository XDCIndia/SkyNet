/**
 * Next.js instrumentation hook — loaded once per server process.
 * Routes Sentry initialisation to the correct config for each runtime.
 * See: https://nextjs.org/docs/app/building-your-application/optimizing/instrumentation
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    await import('./sentry.server.config');
    // #412 upgrade scheduler. Re-enabled now that lib/metrics reuses already
    // registered metrics (#786) — importing ./lib/scheduler here pulls
    // lib/metrics into a second webpack runtime, which previously threw
    // "A metric with the name ... has already been registered" during module
    // init and 500'd every route.
    const { startUpgradeScheduler } = await import('./lib/scheduler');
    startUpgradeScheduler();
    // #1136: optional custom chains file; logs and skips when invalid.
    const { loadCustomChainsAtStartup } = await import('./lib/chains-custom');
    loadCustomChainsAtStartup();
  }

  if (process.env.NEXT_RUNTIME === 'edge') {
    await import('./sentry.edge.config');
  }
}
