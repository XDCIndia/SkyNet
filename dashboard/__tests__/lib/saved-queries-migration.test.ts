/**
 * Static guard for migration 209 — custom query builder saved views (#632).
 *
 * The /api/v1/queries routes persist query plans into skynet.saved_queries
 * and /api/v1/shared-queries resolves public capability tokens; this test
 * verifies the migration creates the table with the columns both code paths
 * rely on, the lookup indexes, and ships a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '209_saved_queries.up.sql'),
  'utf-8'
);
const downSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '209_saved_queries.down.sql'),
  'utf-8'
);

describe('migration 209 — saved_queries table (#632)', () => {
  it('creates skynet.saved_queries', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.saved_queries\b/i,
    );
  });

  it('provides every column written or read by the queries routes', () => {
    const requiredColumns = [
      'id',
      'name',
      'description',
      'definition',
      'created_by',
      'share_token',
      'created_at',
      'updated_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('stores the query plan as JSONB (never raw SQL)', () => {
    expect(upSql).toMatch(/definition\s+JSONB\s+NOT\s+NULL/i);
  });

  it('makes the share token unique so capability lookups stay point reads', () => {
    expect(upSql).toMatch(/share_token\s+VARCHAR\(32\)\s+UNIQUE/i);
  });

  it('indexes case-insensitive name dedup for 409 responses', () => {
    expect(upSql).toMatch(
      /ON\s+skynet\.saved_queries\s*\(\s*lower\(name\)\s*\)/i,
    );
  });

  it('ships a paired rollback that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.saved_queries/i);
  });
});
