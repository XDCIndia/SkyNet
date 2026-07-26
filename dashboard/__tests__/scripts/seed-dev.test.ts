import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// Issue #355: the dev seed (dashboard/scripts/seed-dev.ts) drifted from the
// schema built by the migration replay — it inserted columns that no
// migration creates (sync_percent / node_type / rpc_url on skynet.nodes) and
// used an ON CONFLICT target dropped by migration 035, so dev-bootstrap's
// seed step died and skynet.nodes stayed empty.
//
// This test rebuilds each seeded table's column set from the tracked
// migration files (CREATE TABLE columns + ADD COLUMN − DROP COLUMN, applied
// in id order) and asserts the seed only references columns that exist.

const MIGRATIONS_DIR = join(__dirname, '..', '..', 'migrations');
const SEED = join(__dirname, '..', '..', 'scripts', 'seed-dev.ts');

function buildColumns(table: string): Set<string> {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.up.sql'))
    .sort(); // NNN_ prefix sorts in migration order
  const cols = new Set<string>();

  for (const file of files) {
    const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
    const statements = sql.split(/;\s*(?:\n|$)/);
    for (const stmt of statements) {
      // CREATE TABLE skynet.<table> ( col TYPE ..., ... )
      const create = stmt.match(
        new RegExp(`CREATE TABLE IF NOT EXISTS skynet\\.${table}\\s*\\(([^]*)\\)`, 'i')
      );
      if (create) {
        const body = create[1];
        if (body) {
          for (const line of body.split('\n')) {
            const m = line.trim().match(/^([a-z_][a-z0-9_]*)\s/i);
            const col = m?.[1];
            if (col && !/^(primary|unique|constraint|check|foreign|exclude)\b/i.test(col)) {
              cols.add(col.toLowerCase());
            }
          }
        }
      }
      // ALTER TABLE skynet.<table> ADD/DROP COLUMN ...
      if (new RegExp(`ALTER TABLE skynet\\.${table}\\b`, 'i').test(stmt)) {
        for (const m of stmt.matchAll(/ADD COLUMN(?:\s+IF NOT EXISTS)?\s+([a-z_][a-z0-9_]*)/gi)) {
          const col = m[1];
          if (col) cols.add(col.toLowerCase());
        }
        for (const m of stmt.matchAll(/DROP COLUMN(?:\s+IF EXISTS)?\s+([a-z_][a-z0-9_]*)/gi)) {
          const col = m[1];
          if (col) cols.delete(col.toLowerCase());
        }
      }
    }
  }
  return cols;
}

function seedInserts(seedSql: string): Array<{ table: string; columns: string[] }> {
  const out: Array<{ table: string; columns: string[] }> = [];
  for (const m of seedSql.matchAll(
    /INSERT INTO skynet\.([a-z_]+)\s*\(([^)]*)\)/gi
  )) {
    const table = m[1];
    const colsList = m[2];
    if (!table || !colsList) continue;
    out.push({
      table: table.toLowerCase(),
      columns: colsList.split(',').map((c) => c.trim().toLowerCase()).filter(Boolean),
    });
  }
  return out;
}

describe('seed-dev.ts stays in sync with the migration-built schema (#355)', () => {
  const seed = readFileSync(SEED, 'utf8');
  const inserts = seedInserts(seed);

  it('seeds skynet.nodes (the table issue #355 found empty)', () => {
    expect(inserts.some((i) => i.table === 'nodes')).toBe(true);
  });

  it('every INSERT column exists in the migration-built table', () => {
    for (const { table, columns } of inserts) {
      const known = buildColumns(table);
      expect(known.size, `no columns found for skynet.${table}`).toBeGreaterThan(0);
      for (const col of columns) {
        expect(
          known.has(col),
          `seed inserts skynet.${table}.${col} but no tracked migration creates it`
        ).toBe(true);
      }
    }
  });

  it('nodes ON CONFLICT target matches the (name, chain_id) identity key (migration 035)', () => {
    expect(seed).toContain('ON CONFLICT (name, chain_id)');
  });
});
