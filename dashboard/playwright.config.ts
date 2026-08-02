import { defineConfig, devices } from '@playwright/test';
import { assertSafeE2EEnvironment, E2E_BASE_URL, E2E_PORT } from './tests/e2e-support/safety-guard';

/**
 * Playwright config — Sprint 7 Day 2 (a11y-axe job, #149)
 * Only Chromium needed for axe accessibility scans.
 *
 * #999 Phase 0 — this config used to have no `webServer` block and
 * defaulted `baseURL` to http://localhost:3005, the LIVE PRODUCTION
 * dashboard. That made `npx playwright test` drive production by default,
 * and starting a Next server in any mode (dev/start) boots the background
 * job schedulers in-process (lib/server-init.ts), writing to the live
 * `skynet` database, unless RUN_BACKGROUND_JOBS=false.
 *
 * Fixed by:
 *   - `webServer` now always starts the app on a dedicated port (3010,
 *     never 3005) with RUN_BACKGROUND_JOBS=false, and `reuseExistingServer:
 *     false` so a stray local server can never be silently reused.
 *   - `baseURL` follows the same dedicated port (BASE_URL env can still
 *     override it — see run in one command, `npm run e2e`, at
 *     tests/e2e-support/run-e2e.ts — but the guard below refuses to start
 *     if that override points at the live port anyway).
 *   - `assertSafeE2EEnvironment()` runs right here, at module scope, before
 *     `defineConfig()` is even called. This is deliberate: it makes the
 *     guard part of config *resolution* rather than an opt-in lint or an
 *     optional setup hook, so it fires no matter which command loads this
 *     config (`npx playwright test`, `npm run test:e2e`, `npm run e2e`, a
 *     future CI job — anything that imports this file pays this check).
 *     It throws loudly and aborts before Playwright ever builds its
 *     webServer plugin, i.e. before any Next server or browser can start,
 *     if the resolved baseURL is the live port (3005) or DATABASE_URL does
 *     not name a disposable `skynet_itest_*` database (see
 *     tests/e2e-support/safety-guard.ts and __tests__/integration/setup/
 *     pg-admin.ts, whose disposable-database convention this reuses).
 */

const BASE_URL = process.env.BASE_URL || E2E_BASE_URL;

assertSafeE2EEnvironment({
  baseURL: BASE_URL,
  databaseUrl: process.env.DATABASE_URL,
});

export default defineConfig({
  testDir: './tests',
  timeout: 30_000,
  retries: process.env.CI ? 1 : 0,
  workers: 1, // axe scans are sequential by design
  reporter: [['list'], ['github']],

  use: {
    baseURL: BASE_URL,
    trace: 'on-first-retry',
  },

  webServer: {
    // Deliberately `build && start` (production mode), not `next dev`.
    // `next dev` opens a persistent EventSource to `/_next/webpack-hmr` for
    // HMR that never closes — Playwright's `waitUntil: 'networkidle'`
    // (0 network connections for 500ms) then never resolves, timing out
    // every spec that navigates with it (confirmed: switching from `npm run
    // dev` to this reproduced exactly that failure mode on /war-room, /alerts,
    // and / — all three cleared once switched to build+start). This also
    // matches how tests/README.md documents these specs as having been
    // originally validated (`npm run build && npm start`), not dev mode.
    // `npm start` already honours `PORT` (package.json:
    // `"start": "next start -p ${PORT:-3005}"`) — pinning PORT below to
    // 3010 is what keeps this off the live 3005 app regardless of whatever
    // PORT is set to in the shell or .env/.env.local.
    command: 'npm run build && npm run start',
    url: BASE_URL,
    reuseExistingServer: false,
    // Generous: a from-scratch `next build` measured ~9.5 minutes on this
    // shared, often CPU-contended host (concurrent unrelated builds in
    // sibling worktrees). Correctness (a real, fresh build every run) over
    // speed — see #999 Phase 0's own framing.
    timeout: 900_000,
    env: {
      PORT: String(E2E_PORT),
      // #999 — the single authoritative gate for every background job
      // scheduler (lib/server-init.ts:22's shouldRunBackgroundJobsInProcess,
      // the sole caller of services/background-jobs.ts's startBackgroundJobs()).
      // Confirmed by reading server-init.ts and background-jobs.ts directly:
      // there is exactly one call site, gated by this one predicate — not
      // assumed.
      RUN_BACKGROUND_JOBS: 'false',
      DATABASE_URL: process.env.DATABASE_URL ?? '',
      DB_SCHEMA: process.env.DB_SCHEMA ?? 'skynet',
      API_KEYS: process.env.API_KEYS ?? 'e2e_placeholder_key',
      BASE_URL,
      NEXT_PUBLIC_APP_URL: BASE_URL,
    },
  },

  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
});
