/**
 * #999 Phase 0 — the hard safety guard for the Playwright E2E gate.
 *
 * Why this exists (read this before touching anything in this file):
 *
 *   `dashboard/playwright.config.ts` used to have NO `webServer` block and
 *   defaulted `baseURL` to `http://localhost:3005` — which is the LIVE
 *   PRODUCTION dashboard serving skynet.xdcindia.com. `npx playwright test`
 *   therefore drove production, and any mutating spec mutated production
 *   data. Starting a Next server in ANY mode also boots the background job
 *   schedulers in-process (`lib/server-init.ts` -> `services/background-jobs.ts`),
 *   which write to the live `skynet` database, unless RUN_BACKGROUND_JOBS=false.
 *   Two agents hit this by accident in one week (~323 rows into
 *   skynet.masternode_snapshots; rows into skynet.alerts).
 *
 * This module is imported and invoked at the TOP of playwright.config.ts,
 * outside of defineConfig() — i.e. it runs during config resolution, before
 * Playwright builds its webServer plugin and before any browser or test can
 * start. That is deliberate: a guard living only in a helper script or an
 * "optional" global-setup hook can be bypassed by running
 * `npx playwright test` directly. A guard that throws while the config file
 * itself is being evaluated cannot be skipped by any entry point that loads
 * this config — `npx playwright test`, `npm run test:e2e`, `npm run e2e`,
 * or any CI invocation, all go through the same module evaluation.
 *
 * Two independent checks, both hard failures (throw, not warn):
 *   1. The resolved baseURL's port must not be the live app's port (3005 —
 *      confirmed the default in lib/env.ts's PORT schema, and the port
 *      ecosystem.config.js/start.sh both launch the deployed dashboard on).
 *   2. DATABASE_URL must be set and must name a `skynet_itest_`-prefixed
 *      disposable database — reusing __tests__/integration/setup/pg-admin.ts's
 *      `assertDisposable`/`DISPOSABLE_PREFIX` (the #884 machinery) rather
 *      than inventing a second disposability convention.
 */

import { assertDisposable, DISPOSABLE_PREFIX } from '../../__tests__/integration/setup/pg-admin';

/**
 * The live production dashboard's port. Confirmed (not assumed) against:
 *   - lib/env.ts: `PORT: z.coerce.number().default(3005)`
 *   - ecosystem.config.js: `baseEnv.PORT = pick('PORT', '3005')`
 *   - start.sh: `export PORT=${PORT:-3005}`
 * Every one of these agrees 3005 is the live app's port absent an explicit
 * override, which is exactly the value this gate must never be pointed at.
 */
export const LIVE_APP_PORT = 3005;

/** The dedicated, never-3005 port the E2E gate always runs the app on. */
export const E2E_PORT = 3010;

export const E2E_BASE_URL = `http://localhost:${E2E_PORT}`;

export interface SafetyCheckInput {
  /** The resolved baseURL the Playwright run intends to use. */
  baseURL: string;
  /** The resolved DATABASE_URL the Playwright run (and its webServer) intends to use. */
  databaseUrl: string | undefined;
}

function extractPort(rawUrl: string): number | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.port) return Number(parsed.port);
    // No explicit port: rely on protocol defaults so `http://localhost` isn't
    // misread as "no port configured" and waved through.
    return parsed.protocol === 'https:' ? 443 : 80;
  } catch {
    return null;
  }
}

function extractDatabaseName(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const name = parsed.pathname.replace(/^\//, '');
    return name || null;
  } catch {
    return null;
  }
}

const BANNER =
  '\n' +
  '################################################################\n' +
  '# E2E SAFETY GUARD (#999 Phase 0) — REFUSING TO RUN\n' +
  '################################################################\n';

/**
 * Throws with a loud, explicit message if the environment this Playwright
 * run is about to use could touch the live production dashboard or its
 * live database. Call this before any webServer/browser is started —
 * in practice, at module scope in playwright.config.ts.
 */
export function assertSafeE2EEnvironment(input: SafetyCheckInput): void {
  const problems: string[] = [];

  const resolvedPort = extractPort(input.baseURL);
  if (resolvedPort === null) {
    problems.push(`baseURL "${input.baseURL}" could not be parsed as a URL.`);
  } else if (resolvedPort === LIVE_APP_PORT) {
    problems.push(
      `baseURL resolves to port ${LIVE_APP_PORT}, which is the LIVE PRODUCTION dashboard ` +
        '(skynet.xdcindia.com). The E2E gate must run on a dedicated port ' +
        `(${E2E_PORT}) — never ${LIVE_APP_PORT}. Got baseURL="${input.baseURL}".`
    );
  }

  if (!input.databaseUrl) {
    problems.push(
      'DATABASE_URL is not set. The E2E gate must run against a disposable ' +
        `"${DISPOSABLE_PREFIX}*" database created for this run (see ` +
        '__tests__/integration/setup/pg-admin.ts) — it will not fall back to ' +
        'whatever DATABASE_URL is or is not in the shell/.env, because that value ' +
        'is the live production database on this host.'
    );
  } else {
    const dbName = extractDatabaseName(input.databaseUrl);
    if (!dbName) {
      problems.push(`DATABASE_URL "${input.databaseUrl.replace(/:[^:@]+@/, ':***@')}" has no parseable database name.`);
    } else {
      try {
        assertDisposable(dbName);
      } catch (err) {
        problems.push(
          `DATABASE_URL names database "${dbName}", which is not a disposable ` +
            `"${DISPOSABLE_PREFIX}*" database (pg-admin.ts's assertDisposable rejected it: ${
              (err as Error).message
            }). This almost certainly means DATABASE_URL is pointed at the live ` +
            'production `skynet` database. Refusing to start any browser or webServer.'
        );
      }
    }
  }

  if (problems.length > 0) {
    throw new Error(
      BANNER +
        problems.map((p, i) => `${i + 1}. ${p}`).join('\n') +
        '\n' +
        '################################################################\n' +
        'This guard exists because dashboard/playwright.config.ts previously had no\n' +
        'webServer block and defaulted baseURL to http://localhost:3005 — the live\n' +
        'production dashboard — so `npx playwright test` drove production and any\n' +
        'mutating spec mutated production data (#999). Run `npm run e2e`, which\n' +
        'provisions a disposable database and points the app at port 3010 for you.\n' +
        '################################################################\n'
    );
  }
}
