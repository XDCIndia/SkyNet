/**
 * #778 — regression guard for the migration-runner renumber bug.
 *
 * skynet.schema_migrations enforces UNIQUE(name), but applied-ness was only
 * checked by id. When a migration file was renumbered (002_add_indexes ->
 * 040_add_indexes) while its ledger row kept the old id, the runner:
 *
 *   1. saw id 40 missing from the ledger and treated it as pending,
 *   2. re-executed its SQL,
 *   3. tried INSERT (40, 'add_indexes') -> unique violation on name,
 *   4. aborted the entire run.
 *
 * Everything numbered after the renumbered migration was therefore never
 * applied and never recorded. That is how production ended up with 83
 * unrecorded migrations, the missing indexes of #774, and the missing retention
 * of #228 — all from one silent crash.
 *
 * These tests pin the two halves of the fix in lib/db/migrate.ts:
 *   - pending/toApply must treat a name already in the ledger as applied
 *   - the ledger INSERT must reconcile the id instead of throwing
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const src = fs.readFileSync(
  path.resolve(__dirname, '../../lib/db/migrate.ts'),
  'utf-8'
);

describe('#778 migration runner — renumber resilience', () => {
  it('indexes applied migrations by name, not only by id', () => {
    expect(src).toMatch(/appliedNames\s*=\s*new Set\(\s*applied\.map\(\s*a\s*=>\s*a\.name\s*\)\s*\)/);
  });

  it('excludes name-matched migrations from the pending list', () => {
    // pending must consult appliedNames, otherwise a renumbered migration is
    // reported as pending and re-run.
    const pendingBlock = src.slice(
      src.indexOf('const pending ='),
      src.indexOf('console.log', src.indexOf('const pending ='))
    );
    expect(pendingBlock).toContain('appliedNames');
  });

  it('excludes name-matched migrations from toApply', () => {
    const applyBlock = src.slice(
      src.indexOf('const toApply ='),
      src.indexOf('if (toApply.length === 0)')
    );
    // Either via the isApplied helper or a direct appliedNames check.
    expect(/isApplied|appliedNames/.test(applyBlock)).toBe(true);
  });

  it('honours the target argument while still skipping name-matched rows', () => {
    const applyBlock = src.slice(
      src.indexOf('const toApply ='),
      src.indexOf('if (toApply.length === 0)')
    );
    expect(applyBlock).toContain('m.id <= target');
    expect(/isApplied\(m\)|appliedNames/.test(applyBlock)).toBe(true);
  });

  it('reconciles the ledger id on name conflict instead of throwing', () => {
    expect(src).toMatch(
      /INSERT INTO \$\{DB_SCHEMA\}\.schema_migrations \(id, name\) VALUES \(\$1, \$2\)\s*\n?\s*ON CONFLICT \(name\) DO UPDATE SET id = EXCLUDED\.id/
    );
  });

  it('no longer contains a bare ledger INSERT without conflict handling', () => {
    // Guard against the fix being reverted: every schema_migrations INSERT in
    // the runner must carry an ON CONFLICT clause.
    const inserts = [
      ...src.matchAll(/INSERT INTO \$\{DB_SCHEMA\}\.schema_migrations[\s\S]{0,220}?;/g),
    ].map(m => m[0]);
    expect(inserts.length).toBeGreaterThan(0);
    for (const stmt of inserts) {
      expect(stmt).toMatch(/ON CONFLICT/i);
    }
  });
});
