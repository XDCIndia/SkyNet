#!/usr/bin/env tsx
/**
 * #999 Phase 0 — `npm run e2e`: one command that runs the Playwright E2E
 * suite against a disposable app instance and a disposable database.
 *
 * Never touches the live production dashboard (port 3005) or the live
 * `skynet` database. Concretely, this script:
 *
 *   1. Creates a fresh `skynet_itest_<pid>_<ts>_<rand>` database (reusing
 *      the #884 machinery in __tests__/integration/setup/pg-admin.ts —
 *      the same name-guarded disposability convention the integration
 *      tier already uses, rather than inventing a second scheme).
 *   2. Migrates it from 001 to head using the REAL runner
 *      (lib/db/migrate.ts, via __tests__/integration/setup/run-migrations.ts).
 *   3. Spawns `playwright test` as a child process with DATABASE_URL,
 *      BASE_URL and PORT pinned to the disposable database and the
 *      dedicated E2E port (3010) — playwright.config.ts's webServer then
 *      starts Next on that port with RUN_BACKGROUND_JOBS=false.
 *   4. Always drops the disposable database afterwards (pass, fail, or
 *      crash), then exits with Playwright's own exit code.
 *
 * playwright.config.ts's own module-scope call to
 * tests/e2e-support/safety-guard.ts's assertSafeE2EEnvironment() is the
 * actual hard gate — it re-validates these exact values (and anything else
 * that might be lurking in the shell/.env) the moment the config file
 * loads, so this script being "correct" is not what makes the gate safe;
 * the guard makes it safe even if this script — or a human running
 * `npx playwright test` directly — gets it wrong.
 */

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import {
  createDisposableDatabase,
  dropDisposableDatabase,
  connectionStringFor,
  newDisposableDbName,
} from '../../__tests__/integration/setup/pg-admin';
import { runMigrationsUp } from '../../__tests__/integration/setup/run-migrations';
import { E2E_PORT, E2E_BASE_URL } from './safety-guard';

const DASHBOARD_ROOT = path.resolve(__dirname, '..', '..');

function log(msg: string): void {
  console.log(`[e2e] ${msg}`);
}

async function main(): Promise<number> {
  const dbName = newDisposableDbName();
  const databaseUrl = connectionStringFor(dbName);

  log(`creating disposable database ${dbName}`);
  await createDisposableDatabase(dbName);

  let exitCode = 1;
  try {
    log('applying migrations 001..head via lib/db/migrate.ts (real runner)');
    const migration = runMigrationsUp(databaseUrl);
    if (migration.stdout) process.stdout.write(migration.stdout);
    if (migration.stderr) process.stderr.write(migration.stderr);

    if (!migration.ok) {
      throw new Error(
        `migrations failed to apply to ${dbName} (exit ${migration.status}) — see output above. ` +
          'Refusing to start the app or run any spec against an unmigrated database.'
      );
    }

    log(`${dbName} is at head — starting Playwright against ${E2E_BASE_URL} (port ${E2E_PORT})`);

    const playwrightBin = path.join(DASHBOARD_ROOT, 'node_modules', '.bin', 'playwright');
    const extraArgs = process.argv.slice(2);

    const run = spawnSync(playwrightBin, ['test', ...extraArgs], {
      cwd: DASHBOARD_ROOT,
      stdio: 'inherit',
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl,
        DB_SCHEMA: 'skynet',
        API_KEYS: process.env.API_KEYS ?? 'e2e_placeholder_key',
        PORT: String(E2E_PORT),
        BASE_URL: E2E_BASE_URL,
        RUN_BACKGROUND_JOBS: 'false',
        NODE_ENV: 'test',
      },
    });

    exitCode = run.status ?? 1;
  } finally {
    log(`dropping disposable database ${dbName}`);
    await dropDisposableDatabase(dbName).catch((cleanupErr) => {
      console.error(`[e2e] failed to drop ${dbName} — drop it manually:`, cleanupErr);
    });
  }

  return exitCode;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error('[e2e] fatal:', err);
    process.exit(1);
  });
