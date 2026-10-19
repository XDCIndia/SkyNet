/**
 * Server-side initialization
 * 
 * This file runs once on server startup to initialize background services.
 * Must be imported in a server component (like layout.tsx) to execute.
 * 
 * Issue: #684 - Alert Trigger Engine Not Connected
 */

import { startBackgroundJobs } from '@/services/background-jobs';
import { logger } from '@/lib/logger';

// Track if initialization has already run
let initialized = false;

/**
 * Predicate to decide whether the current process should run background jobs
 * in-process. Jobs are OPT-IN (#1095): only RUN_BACKGROUND_JOBS=true starts
 * them from this import. Any server start (laptop, test run, Helm install) with
 * a real DATABASE_URL used to write alerts/deletes/webhooks by default.
 * The standalone worker (worker.ts) does not use this predicate: it calls
 * startBackgroundJobs() directly, so a missing env can never stop its jobs.
 */
export function shouldRunBackgroundJobsInProcess(env: Record<string, string | undefined> = process.env): boolean {
  // Never run jobs during `next build` (#1030). Next imports the root layout in
  // every build worker to collect page data, and app/layout.tsx imports this
  // module unconditionally — so a build that forgets RUN_BACKGROUND_JOBS=false
  // starts the full scheduler suite once per worker against whatever database
  // .env points at. That is how a deploy came to log seven jobs failing with
  // "Circuit breaker 'database' is OPEN", and how an earlier build spawned 19
  // workers and saturated a connection limit.
  //
  // deploy.sh now passes the flag explicitly, but relying on every caller to
  // remember it makes the safe path the one that requires knowledge. A build
  // has no use for a scheduler in any environment, so refuse structurally and
  // let the flag be the belt rather than the only brace. NEXT_PHASE is set by
  // Next itself during a production build.
  if (env.NEXT_PHASE === 'phase-production-build') return false;

  return env.RUN_BACKGROUND_JOBS === 'true';
}

/**
 * Initialize server-side services
 * This function is safe to call multiple times - it only runs once
 */
export function initializeServer(): void {
  if (initialized) {
    return;
  }

  // Only run on server
  if (typeof window !== 'undefined') {
    return;
  }

  logger.info('=== XDC SkyNet Server Initialization ===');

  try {
    // Start background jobs only when explicitly enabled for this process (#1095)
    if (shouldRunBackgroundJobsInProcess()) {
      startBackgroundJobs();
    }

    initialized = true;
    logger.info('=== Server Initialization Complete ===');
  } catch (error) {
    logger.error('Server initialization failed', { error });
  }
}

// Auto-initialize when this module is imported
initializeServer();
