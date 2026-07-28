/**
 * Schema-drift guard for #795 — "the migration set cannot rebuild
 * production's schema".
 *
 * Root cause: migrations 103/113/149/159 all reference
 * skynet.alert_rules.condition_type (and its sibling "rich rule" columns —
 * name, description, threshold_value, duration_minutes, severity,
 * updated_at) as if they already existed, but no migration ever created
 * them — migration 002 only ever created the original
 * type/condition/channels shape. On production the columns arrived out of
 * band (a schema.sql patch applied outside the ledger, long before any of
 * 103/113/149/159 existed), so nobody noticed until a genuinely fresh
 * `db:migrate` died at 103 with `column "condition_type" does not exist`.
 *
 * This file has two layers:
 *
 *   1. A STATIC guard (always runs, no DB required) that replays the
 *      migration files in id order and fails if any migration references an
 *      alert_rules column that no migration up to and including that one has
 *      created — the exact defect class behind #795. This is the fast,
 *      always-on regression guard.
 *
 *   2. A DB-BACKED guard (skipped unless TEST_DATABASE_URL/DATABASE_URL points
 *      at a real, credentialed Postgres) that actually runs
 *      `npm run db:migrate`'s underlying `migrate()` against a freshly
 *      dropped `skynet` schema and asserts it completes with 0 pending and
 *      the expected alert_rules shape — the literal acceptance criterion
 *      from #795: "npm run db:migrate against a genuinely empty Postgres
 *      completes with 0 pending". This is the ground-truth check; CI's
 *      migration-smoke job (.github/workflows/ci.yml) runs the equivalent
 *      against a real Postgres service, but CI is currently dead on a
 *      billing block, so this gives the same signal locally / in `npm run
 *      db:migrate` itself.
 *
 * WARNING: the DB-backed layer drops and recreates the `skynet` schema in
 * the target database (DROP SCHEMA skynet CASCADE). Point TEST_DATABASE_URL
 * only at a throwaway database, e.g.:
 *   TEST_DATABASE_URL=postgresql://skynet:***@localhost:5433/skynet_test \
 *     npx vitest run __tests__/lib/schema-drift-guard-795.test.ts
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { Pool } from 'pg';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');

// ─────────────────────────────────────────────────────────────────────────
// Layer 1 — static replay guard
// ─────────────────────────────────────────────────────────────────────────

interface ParsedMigration {
  id: number;
  name: string;
  up: string;
}

function loadUpMigrations(): ParsedMigration[] {
  const files = fs.readdirSync(MIGRATIONS_DIR);
  const migrations: ParsedMigration[] = [];
  for (const file of files) {
    const m = file.match(/^(\d+)_(.+)\.up\.sql$/);
    if (!m) continue;
    const [, idStr, name] = m;
    migrations.push({
      id: parseInt(idStr!, 10),
      name: name!,
      up: fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf-8'),
    });
  }
  return migrations.sort((a, b) => a.id - b.id);
}

/** Columns skynet.alert_rules has the moment migration 002 finishes. */
const BASELINE_ALERT_RULES_COLUMNS = new Set([
  'id',
  'node_id',
  'type',
  'condition',
  'channels',
  'is_active',
  'cooldown_minutes',
  'last_triggered_at',
  'created_at',
]);

/** Columns this migration's up.sql adds to skynet.alert_rules, in file order. */
function columnsAddedTo(upSql: string, table: string): string[] {
  const added: string[] = [];
  // ALTER TABLE skynet.<table> ... ADD COLUMN IF NOT EXISTS <col> ...
  // pg allows multiple ADD COLUMN clauses comma-separated in one ALTER TABLE.
  const alterRe = new RegExp(
    `ALTER TABLE\\s+skynet\\.${table}\\b([\\s\\S]*?);`,
    'gi'
  );
  let alterMatch: RegExpExecArray | null;
  while ((alterMatch = alterRe.exec(upSql)) !== null) {
    const body = alterMatch[1]!;
    const colRe = /ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+(\w+)/gi;
    let colMatch: RegExpExecArray | null;
    while ((colMatch = colRe.exec(body)) !== null) {
      added.push(colMatch[1]!.toLowerCase());
    }
  }
  return added;
}

/**
 * Bare column-name references this migration makes to skynet.alert_rules
 * that must already exist: CHECK constraint bodies and explicit INSERT
 * column lists. Deliberately narrow (regex, not a SQL parser) — it targets
 * the exact patterns 103/113/149/159 used, not general SQL.
 */
function columnsReferencedOn(upSql: string, table: string): string[] {
  const refs = new Set<string>();

  // CHECK (condition_type IN (...)) / CHECK (condition_type::text = ANY(...))
  // — scoped to ALTER TABLE skynet.<table> ... ; blocks only, so a CHECK
  // constraint belonging to some other table (e.g. skynet.oncall_rotations)
  // whose column happens to share a name (status, category, ...) is not
  // mistaken for a reference to skynet.alert_rules.<that column>.
  const alterRe = new RegExp(
    `ALTER TABLE\\s+skynet\\.${table}\\b([\\s\\S]*?);`,
    'gi'
  );
  let m: RegExpExecArray | null;
  while ((m = alterRe.exec(upSql)) !== null) {
    const body = m[1]!;
    const checkRe = /CHECK\s*\(\s*(\w+)/gi;
    let checkMatch: RegExpExecArray | null;
    while ((checkMatch = checkRe.exec(body)) !== null) {
      refs.add(checkMatch[1]!.toLowerCase());
    }
  }

  // INSERT INTO skynet.<table> (col1, col2, ...)
  const insertRe = new RegExp(
    `INSERT\\s+INTO\\s+skynet\\.${table}\\s*\\(([^)]+)\\)`,
    'gi'
  );
  while ((m = insertRe.exec(upSql)) !== null) {
    for (const col of m[1]!.split(',')) {
      refs.add(col.trim().toLowerCase());
    }
  }

  return [...refs];
}

describe('#795 static guard — alert_rules columns are created before they are referenced', () => {
  const migrations = loadUpMigrations();

  it('finds the migration set (sanity check the parser works)', () => {
    expect(migrations.length).toBeGreaterThan(100);
  });

  it('never references an alert_rules column that no migration up to that point created', () => {
    const known = new Set(BASELINE_ALERT_RULES_COLUMNS);
    const violations: string[] = [];

    for (const migration of migrations) {
      // Columns this migration itself adds become known immediately — safe
      // to reference later in the SAME file, since within one migration's
      // up.sql every ADD COLUMN executes (in file order) before any later
      // statement in the same transaction. This is exactly what 103 does:
      // add condition_type, then CHECK against it a few lines down.
      for (const col of columnsAddedTo(migration.up, 'alert_rules')) {
        known.add(col);
      }

      const referenced = columnsReferencedOn(migration.up, 'alert_rules');
      for (const col of referenced) {
        if (!known.has(col)) {
          violations.push(
            `migration ${migration.id.toString().padStart(3, '0')}_${migration.name} ` +
              `references skynet.alert_rules.${col}, which no migration up to and ` +
              `including ${migration.id} has created`
          );
        }
      }
    }

    expect(violations, violations.join('\n')).toEqual([]);
  });

  it('migration 103 establishes the full rich-rule column set before any later migration needs it (#795)', () => {
    const m103 = migrations.find((m) => m.id === 103);
    expect(m103).toBeDefined();
    const added = columnsAddedTo(m103!.up, 'alert_rules');
    for (const col of [
      'name',
      'description',
      'condition_type',
      'threshold_value',
      'duration_minutes',
      'severity',
      'updated_at',
    ]) {
      expect(added, `migration 103 must ADD COLUMN IF NOT EXISTS ${col}`).toContain(col);
    }
  });

  it('migration 103 relaxes the legacy type/condition/channels NOT NULLs so seed INSERTs (113+) do not violate them', () => {
    const m103 = migrations.find((m) => m.id === 103);
    expect(m103).toBeDefined();
    for (const col of ['type', 'condition', 'channels']) {
      expect(m103!.up).toMatch(new RegExp(`ALTER\\s+COLUMN\\s+${col}\\s+DROP\\s+NOT\\s+NULL`, 'i'));
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Layer 2 — DB-backed: actually run the migration set against a fresh schema
// ─────────────────────────────────────────────────────────────────────────

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;

// lib/test-utils.ts (global vitest setup) stubs DATABASE_URL with a
// passwordless URL for import-time Pool construction — that stub must not
// defeat the skip guard (pg SCRAM rejects a missing password). Only run
// against a credentialed URL, same guard as __tests__/lib/stats-views.test.ts.
const HAS_REAL_TEST_DB = (() => {
  try {
    return !!TEST_DATABASE_URL && !!new URL(TEST_DATABASE_URL).password;
  } catch {
    return false;
  }
})();

describe.skipIf(!HAS_REAL_TEST_DB)('#795 DB-backed guard — fresh db:migrate reaches 0 pending', () => {
  let pool: Pool;

  beforeAll(async () => {
    const { Pool: RealPool } = await vi.importActual<typeof import('pg')>('pg');
    pool = new RealPool({ connectionString: TEST_DATABASE_URL });
    await pool.query('DROP SCHEMA IF EXISTS skynet CASCADE');
  }, 60_000);

  afterAll(async () => {
    await pool.query('DROP SCHEMA IF EXISTS skynet CASCADE');
    await pool.end();
  });

  it('runs every migration from scratch with 0 pending left over', async () => {
    const { migrate } = await import('../../lib/db/migrate');
    await migrate(pool);

    const migrationFileCount = loadUpMigrations().length;
    const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM skynet.schema_migrations');
    expect(rows[0].n).toBe(migrationFileCount);
  }, 120_000);

  it('produces the alert_rules shape production actually has', async () => {
    const { rows } = await pool.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'skynet' AND table_name = 'alert_rules'`
    );
    const columns = new Set(rows.map((r) => r.column_name));
    for (const col of [
      'id', 'node_id', 'type', 'condition', 'channels', 'name', 'description',
      'condition_type', 'threshold_value', 'duration_minutes', 'severity',
      'updated_at', 'restore_threshold_value', 'min_breach_minutes',
      'expression', 'group_by', 'for_duration_minutes', 'config_slug',
      'config_version',
    ]) {
      expect(columns.has(col), `expected skynet.alert_rules.${col} after a fresh migration run`).toBe(true);
    }
  });

  it('leaves type/condition/channels nullable, matching production', async () => {
    const { rows } = await pool.query(
      `SELECT column_name, is_nullable FROM information_schema.columns
       WHERE table_schema = 'skynet' AND table_name = 'alert_rules'
         AND column_name IN ('type', 'condition', 'channels')`
    );
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.is_nullable, `${row.column_name} should be nullable`).toBe('YES');
    }
  });
});
