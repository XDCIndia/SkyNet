/**
 * Static guard for migration 219 — adds skynet.issues.resolution_note, the
 * column backing the required reason on bulk close/resolve (#102).
 *
 * Modeled on __tests__/lib/core-indexes-migration.test.ts: pins the migration
 * files' shape so up/down stay paired and idempotent, and cross-checks
 * against the checked-in schema.sql snapshot and the bulk route that
 * actually writes the column.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '219_issues_resolution_note.up.sql'),
  'utf-8'
);
const downSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '219_issues_resolution_note.down.sql'),
  'utf-8'
);
const schemaSql = fs.readFileSync(
  path.resolve(__dirname, '../../lib/db/schema.sql'),
  'utf-8'
);
const bulkRouteSrc = fs.readFileSync(
  path.resolve(__dirname, '../../app/api/v1/issues/bulk/route.ts'),
  'utf-8'
);

describe('migration 219 — issues.resolution_note', () => {
  it('does not reuse an existing migration id', () => {
    const ids = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith('.up.sql'))
      .map((f) => f.split('_')[0]);
    const occurrences = ids.filter((id) => id === '219');
    expect(
      occurrences.length,
      'migration id 219 must be unique — duplicate ids have caused production incidents (#778, #774, #228)'
    ).toBe(1);
  });

  it('adds resolution_note as a nullable TEXT column, guarded with IF NOT EXISTS', () => {
    expect(upSql).toMatch(
      /ALTER TABLE\s+skynet\.issues\s+ADD COLUMN IF NOT EXISTS\s+resolution_note\s+TEXT/i
    );
  });

  it('has a paired rollback dropping exactly the column it added', () => {
    expect(downSql).toMatch(
      /ALTER TABLE\s+skynet\.issues\s+DROP COLUMN IF EXISTS\s+resolution_note/i
    );
  });

  it('is reflected in the checked-in schema.sql snapshot', () => {
    // schema.sql is a full pg_dump-style snapshot; the issues table
    // definition must include the new column so a fresh DB built from
    // schema.sql alone matches one built via migrations.
    const issuesTableMatch = schemaSql.match(
      /CREATE TABLE (?:IF NOT EXISTS )?skynet\.issues \(([\s\S]*?)\);/
    );
    expect(issuesTableMatch, 'skynet.issues table definition not found in schema.sql').toBeTruthy();
    expect(issuesTableMatch![1]).toMatch(/resolution_note\s+text/i);
  });

  it('is the column the bulk-resolve route actually writes (reason is persisted, not just validated)', () => {
    expect(bulkRouteSrc).toMatch(/resolution_note\s*=\s*CASE WHEN \$1 = 'resolved' THEN \$4 ELSE NULL END/);
  });
});
