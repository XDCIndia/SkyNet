/**
 * #884 — integration tier global setup.
 *
 * Runs ONCE for the whole `npm run test:integration` invocation (see
 * vitest.integration.config.ts). It:
 *
 *   1. Creates one disposable Postgres database
 *      (`skynet_itest_<pid>_<ts>_<rand>`) on the shared skynet-postgres
 *      container — see setup/pg-admin.ts for why this container and why
 *      that name is the safety boundary against the live `skynet` database.
 *   2. Applies every migration from 001 to head using the REAL runner
 *      (lib/db/migrate.ts, via setup/run-migrations.ts) — a broken,
 *      colliding, or missing migration fails the whole tier right here,
 *      before a single test runs.
 *   3. Hands the resulting connection string to every test file via
 *      vitest's provide()/inject() context (see provided-context.d.ts).
 *   4. On teardown, drops the disposable database.
 *
 * Most *.integration.test.ts files share this one migrated-to-head database
 * (read-mostly assertions, or writes to tables scoped by a unique id per
 * test). Tests that need a DIFFERENT migration state — e.g.
 * regressions/issue-812-audit-log.integration.test.ts, which deliberately
 * migrates only to 224 (no audit_log table) to reproduce the incident — spin
 * up and tear down their OWN additional disposable database inside the test
 * file itself, using the same setup/pg-admin.ts helpers. That is by design:
 * it keeps the shared database's schema state predictable for every other
 * test in the run.
 */

import type { GlobalSetupContext } from 'vitest/node';
import {
  createDisposableDatabase,
  dropDisposableDatabase,
  connectionStringFor,
  newDisposableDbName,
} from './pg-admin';
import { runMigrationsUp } from './run-migrations';

export default async function setup({ provide }: GlobalSetupContext) {
  const dbName = newDisposableDbName();
  const databaseUrl = connectionStringFor(dbName);

  console.log(`\n[integration] creating disposable database ${dbName}`);
  await createDisposableDatabase(dbName);

  console.log('[integration] applying migrations 001..head via lib/db/migrate.ts (real runner)');
  const result = runMigrationsUp(databaseUrl);
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);

  if (!result.ok) {
    // The database is unusable for the rest of the run — clean it up before
    // failing loudly rather than leaking it.
    await dropDisposableDatabase(dbName).catch((cleanupErr) => {
      console.error(`[integration] failed to clean up ${dbName} after migration failure:`, cleanupErr);
    });
    throw new Error(
      `[integration] migrations failed to apply to the disposable database (exit ${result.status}). ` +
        'See stdout/stderr above. The integration tier cannot run against a database whose schema ' +
        'is not at head — this IS the #884 gap the tier exists to close: a broken migration must ' +
        'fail here, red, not ship silently.'
    );
  }

  provide('itestDatabaseUrl', databaseUrl);
  provide('itestDatabaseName', dbName);
  provide('itestApiKey', 'itest_master_key');

  console.log(`[integration] ${dbName} is at head — running integration suite\n`);

  return async () => {
    console.log(`\n[integration] dropping disposable database ${dbName}`);
    await dropDisposableDatabase(dbName);
  };
}
