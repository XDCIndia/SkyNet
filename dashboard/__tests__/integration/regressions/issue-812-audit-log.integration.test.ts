/**
 * #884 — the side-by-side proof this tier is built to deliver: reproduce
 * #812 for real, and show that a mocked unit test cannot.
 *
 * #812, verbatim from the incident history: `auditLog()` was wired into six
 * privileged paths; `skynet.audit_log` (created only by migration 225) did
 * not exist; the helper caught the "relation does not exist" error and
 * logged a warning; CI stayed green for weeks because
 * __tests__/services/audit-log.test.ts mocks `query()` — it asserts
 * `auditLog()` calls `query()` with SQL containing `INSERT INTO
 * skynet.audit_log`, then hands back whatever the test tells it to
 * (`mockQuery.mockResolvedValue(...)`). The mock has no schema. It cannot
 * fail this way, ever, by construction — see the contrast test below, which
 * runs the *exact same* mocked assertion pattern against a stub and shows it
 * passes regardless of whether the table exists.
 *
 * This file creates its OWN dedicated disposable database (separate from the
 * shared one every other *.integration.test.ts file uses — global-setup.ts's
 * shared database is always migrated to head) so it can deliberately
 * withhold migration 225, run the real INSERT, watch it fail against real
 * Postgres, then apply 225 and watch the identical statement succeed.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Pool } from 'pg';
import { vi } from 'vitest';
import {
  createDisposableDatabase,
  dropDisposableDatabase,
  connectionStringFor,
  newDisposableDbName,
} from '../setup/pg-admin';
import { runMigrationsUp } from '../setup/run-migrations';

// The literal INSERT services/audit-log.ts's buildInsert() executes —
// duplicated verbatim (not imported) because the entire point of this test
// is running it directly against a controlled migration state via a raw
// pool, independent of the shared `@/lib/db` singleton (which is pinned to
// the OTHER disposable database for this whole worker — see
// setup/env-setup.ts). Kept in sync by services/audit-log.ts's own
// docblock pointing back at this file.
const AUDIT_LOG_INSERT = `INSERT INTO skynet.audit_log
     (actor, action, target_type, target_id, target_name, metadata, ip_address, user_agent, created_at)
   VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())`;

function insertParams(actor: string) {
  return [actor, 'node.delete', 'node', 'n1', null, null, null, null];
}

describe('#812 reproduction — real Postgres catches the missing table; a mocked query() cannot', () => {
  let dbName: string;
  let pool: Pool;

  beforeAll(async () => {
    dbName = newDisposableDbName();
    await createDisposableDatabase(dbName);
    pool = new Pool({ connectionString: connectionStringFor(dbName), max: 2 });
  }, 60_000);

  afterAll(async () => {
    await pool.end();
    await dropDisposableDatabase(dbName);
  }, 60_000);

  it('STEP 1 — migrated only to 224 (audit_log does not exist yet): the real INSERT throws', async () => {
    const result = runMigrationsUp(connectionStringFor(dbName), 224);
    expect(result.ok).toBe(true); // migrations 001-224 themselves must apply cleanly

    // Sanity check: the table genuinely does not exist at this migration state.
    const tableCheck = await pool.query(
      `SELECT to_regclass('skynet.audit_log') AS reg`
    );
    expect(tableCheck.rows[0].reg).toBeNull();

    // This is the #812 failure, reproduced verbatim: the exact INSERT
    // services/audit-log.ts's buildInsert() constructs, run against real
    // Postgres with the table absent.
    await expect(pool.query(AUDIT_LOG_INSERT, insertParams('itest-812-before'))).rejects.toThrow(
      /relation "skynet\.audit_log" does not exist/
    );
  }, 30_000);

  it('CONTRAST — the same scenario against a mocked query() never fails (this is the #812 gap)', async () => {
    // This mirrors __tests__/services/audit-log.test.ts's own mocking
    // pattern exactly: mockQuery is a bare vi.fn() with no schema, no
    // constraints, no notion of which migrations have run. Configuring it to
    // resolve (as a naive test — or, historically, as the ONLY test that
    // existed for six privileged call sites before #892 added the negative
    // case) means the assertion "auditLog's INSERT resolves" is true whether
    // or not skynet.audit_log has ever existed in any real database.
    const mockQuery = vi.fn().mockResolvedValue({ rows: [] });

    await expect(mockQuery(AUDIT_LOG_INSERT, insertParams('itest-812-mock'))).resolves.toEqual({ rows: [] });
    // The mock was called with the "right" SQL text — the only thing a
    // mocked unit test can ever verify — regardless of schema reality.
    expect(mockQuery).toHaveBeenCalledWith(AUDIT_LOG_INSERT, insertParams('itest-812-mock'));
  });

  it('STEP 2 — restore: apply migration 225, and the identical INSERT now succeeds', async () => {
    const result = runMigrationsUp(connectionStringFor(dbName)); // no target = up to head
    expect(result.ok).toBe(true);

    const tableCheck = await pool.query(`SELECT to_regclass('skynet.audit_log') AS reg`);
    // Postgres prints regclass unqualified when the schema is on search_path
    // (the connecting role here is named "skynet", and Postgres's default
    // search_path is `"$user",public` — so "skynet" resolves implicitly).
    // Assert non-null (table exists) rather than a specific string form.
    expect(tableCheck.rows[0].reg).not.toBeNull();

    await pool.query(AUDIT_LOG_INSERT, insertParams('itest-812-after'));
    const row = await pool.query(`SELECT actor FROM skynet.audit_log WHERE actor = $1`, ['itest-812-after']);
    expect(row.rows).toHaveLength(1);
  }, 30_000);
});
