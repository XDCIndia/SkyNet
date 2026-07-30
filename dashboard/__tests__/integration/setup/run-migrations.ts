/**
 * #884 — apply migrations to a disposable database using the REAL runner
 * (lib/db/migrate.ts), not a re-implementation of it.
 *
 * Spawned as a child process (rather than importing `migrate()` in-process)
 * so it gets a clean `lib/env` module load with DATABASE_URL pointed at the
 * disposable database — `lib/env.ts` parses `process.env` into a frozen
 * `export const env` at import time, and by the time any test file's own
 * imports run, something in this same worker process may already have
 * imported `@/lib/env` (pulling in the wrong DATABASE_URL permanently for
 * that process). A subprocess sidesteps that entirely and doubles as an
 * end-to-end check of the exact CLI command operators run
 * (`npm run db:migrate` -> `tsx lib/db/migrate.ts up`).
 */

import { spawnSync } from 'node:child_process';
import path from 'node:path';

export const DASHBOARD_ROOT = path.resolve(__dirname, '..', '..', '..');

export interface MigrateResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  status: number | null;
}

export function runMigrationsUp(databaseUrl: string, target?: number): MigrateResult {
  const tsx = path.join(DASHBOARD_ROOT, 'node_modules', '.bin', 'tsx');
  const args = ['lib/db/migrate.ts', 'up'];
  if (target !== undefined) args.push(String(target));

  const result = spawnSync(tsx, args, {
    cwd: DASHBOARD_ROOT,
    encoding: 'utf-8',
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      DB_SCHEMA: 'skynet',
      API_KEYS: process.env.API_KEYS ?? 'itest_master_key',
      NODE_ENV: 'test',
    },
  });

  return {
    ok: result.status === 0,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    status: result.status,
  };
}
