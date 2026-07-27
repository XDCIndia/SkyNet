/**
 * #787 — regression guard: no migration may write to the legacy
 * skynet.migrations table.
 *
 * skynet.migrations is created only by the deprecated `db:init:legacy` path
 * (lib/db/schema.sql / lib/db/schema-skynet.sql), never by any migration.
 * Migrations 111, 118 and 210 each ended with a self-registration statement
 * targeting that table:
 *
 *   INSERT INTO skynet.migrations (name) VALUES ('111_upgrade_events')
 *   ON CONFLICT (name) DO NOTHING;
 *
 * On the canonical path (`npm run db:migrate` against a genuinely empty
 * database) that relation doesn't exist yet, so the INSERT aborted the
 * transaction and every migration from 111 onward silently never applied.
 *
 * The runner (lib/db/migrate.ts) already writes its own ledger row into
 * skynet.schema_migrations after each migration succeeds, so no migration
 * ever needs to touch skynet.migrations itself, in either direction. This
 * test sweeps every *.up.sql / *.down.sql in the migrations directory so a
 * future migration can't reintroduce the pattern.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');

const migrationFiles = fs
  .readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith('.up.sql') || f.endsWith('.down.sql'))
  .sort();

describe('#787 migrations — no writes to the legacy skynet.migrations table', () => {
  it('found migration files to check (sanity check the sweep itself runs)', () => {
    expect(migrationFiles.length).toBeGreaterThan(0);
  });

  it('no migration file contains an INSERT INTO skynet.migrations', () => {
    const offenders = migrationFiles.filter((f) => {
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf-8');
      return /INSERT\s+INTO\s+skynet\.migrations\b/i.test(sql);
    });
    expect(
      offenders,
      `migration(s) ${JSON.stringify(offenders)} insert into skynet.migrations, a ` +
        'table only the deprecated db:init:legacy path creates. A fresh ' +
        '`npm run db:migrate` run will abort at the first offender. Remove the ' +
        'INSERT — the runner already records the migration in ' +
        'skynet.schema_migrations.'
    ).toEqual([]);
  });

  it('no migration file contains a DELETE FROM skynet.migrations', () => {
    const offenders = migrationFiles.filter((f) => {
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf-8');
      return /DELETE\s+FROM\s+skynet\.migrations\b/i.test(sql);
    });
    expect(
      offenders,
      `migration(s) ${JSON.stringify(offenders)} delete from skynet.migrations. ` +
        'Nothing writes a row there anymore, so nothing should delete one either ' +
        '— the runner owns rollback of its own ledger row in ' +
        'skynet.schema_migrations.'
    ).toEqual([]);
  });
});
