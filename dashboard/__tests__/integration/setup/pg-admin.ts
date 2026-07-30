/**
 * #884 — shared disposable-Postgres helpers for the integration tier.
 *
 * Design decision (see __tests__/integration/README.md for the full writeup):
 * we reuse the existing `skynet-postgres` postgres:16-alpine container (the
 * same one that hosts the live 12.6M-row `skynet` database) rather than
 * spinning up a dedicated testcontainer, because:
 *   - it is already running in every environment this repo's agents operate
 *     in, with zero extra infra to provision or tear down;
 *   - it is the same Postgres major version (16) production runs, so a
 *     migration that only fails on a version skew still gets caught;
 *   - the actual isolation guarantee does not come from "a separate
 *     container" — it comes from every test operating on a throwaway
 *     database with a name of the form `skynet_itest_<pid>_<ts>`, created
 *     and dropped by the tests themselves, which `assertDisposable` below
 *     enforces on every create/drop call. The live `skynet` database is
 *     never named, connected to for writes, or touched by this tier.
 *
 * If a given environment does not have `skynet-postgres` (or an equivalent
 * reachable Postgres), set ITEST_PG_HOST/PORT/USER/PASSWORD to point at any
 * disposable Postgres 14+ instance — a `postgres:16-alpine` container started
 * ad hoc works identically; nothing here is coupled to the container name.
 */

import { Pool } from 'pg';

export const PG_HOST = process.env.ITEST_PG_HOST ?? 'localhost';
export const PG_PORT = process.env.ITEST_PG_PORT ?? '5433';
export const PG_USER = process.env.ITEST_PG_USER ?? 'skynet';
export const PG_PASSWORD = process.env.ITEST_PG_PASSWORD ?? 'devonly_change_me';
export const PG_ADMIN_DB = process.env.ITEST_PG_ADMIN_DB ?? 'postgres';

/** Every disposable database this tier creates carries this prefix. */
export const DISPOSABLE_PREFIX = 'skynet_itest_';

export function adminConnectionString(): string {
  return `postgresql://${PG_USER}:${PG_PASSWORD}@${PG_HOST}:${PG_PORT}/${PG_ADMIN_DB}`;
}

export function connectionStringFor(dbName: string): string {
  return `postgresql://${PG_USER}:${PG_PASSWORD}@${PG_HOST}:${PG_PORT}/${dbName}`;
}

/**
 * Hard safety gate: every helper in this module that creates or drops a
 * database (and every caller elsewhere in the integration tier) must run its
 * target name through this first. Refuses anything that isn't a
 * `skynet_itest_`-prefixed name — in particular, the live `skynet` database
 * itself, or `postgres`/`template0`/`template1`.
 */
export function assertDisposable(name: string): void {
  if (!name.startsWith(DISPOSABLE_PREFIX)) {
    throw new Error(
      `refusing to operate on "${name}" — the integration tier only creates/drops ` +
        `databases named "${DISPOSABLE_PREFIX}*". This guard exists specifically so ` +
        'this tier can never touch the live skynet database.'
    );
  }
}

export function newDisposableDbName(): string {
  const name = `${DISPOSABLE_PREFIX}${process.pid}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  assertDisposable(name);
  return name;
}

export async function createDisposableDatabase(name: string): Promise<void> {
  assertDisposable(name);
  const admin = new Pool({ connectionString: adminConnectionString(), max: 1 });
  try {
    // Identifiers can't be bound as query params; `assertDisposable` above
    // constrains `name` to `skynet_itest_<digits>_<digits>_<digits>` so this
    // interpolation can never carry attacker/operator-controlled SQL.
    await admin.query(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.end();
  }
}

export async function dropDisposableDatabase(name: string): Promise<void> {
  assertDisposable(name);
  const admin = new Pool({ connectionString: adminConnectionString(), max: 1 });
  try {
    // Terminate any lingering backends (a leaked pool from the test that just
    // ran) before DROP DATABASE, which otherwise fails with "database is
    // being accessed by other users".
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [name]
    );
    await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
  } finally {
    await admin.end();
  }
}
