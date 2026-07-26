/**
 * Regression guard for issue #367 — Missing divergence_events Table.
 *
 * lib/fork-detector.ts persists fork detection events to
 * skynet.divergence_events, which previously existed only in the repo-root
 * migrations/005_add_divergence_events.sql — a file the dashboard migration
 * runner (lib/db/migrate.ts) never applies, and which lacked the
 * UNIQUE(block_number, detected_at) constraint the detector's ON CONFLICT
 * clause needs. This test statically verifies that migration 128 creates the
 * table with every column the detector writes/reads, adds that unique
 * constraint, and ships a paired rollback migration.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upPath = path.join(MIGRATIONS_DIR, '128_divergence_events.up.sql');
const downPath = path.join(MIGRATIONS_DIR, '128_divergence_events.down.sql');

const upSql = fs.readFileSync(upPath, 'utf-8');
const downSql = fs.readFileSync(downPath, 'utf-8');

describe('migration 128 — divergence_events table (#367)', () => {
  it('creates skynet.divergence_events', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.divergence_events\b/i,
    );
  });

  it('adds UNIQUE(block_number, detected_at) for the detector ON CONFLICT clause', () => {
    // persistDivergenceEvent() in lib/fork-detector.ts relies on this
    // constraint for its ON CONFLICT (block_number, detected_at) upsert.
    expect(upSql).toMatch(/UNIQUE\s*\(\s*block_number\s*,\s*detected_at\s*\)/i);
  });

  it('provides every column written or read by lib/fork-detector.ts', () => {
    const requiredColumns = [
      'block_number',
      'severity',
      'affected_clients',
      'expected_hash',
      'divergent_hashes',
      'detected_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('keeps the repo-root migrations/005 SQL consistent with the constraint', () => {
    const rootSql = fs.readFileSync(
      path.resolve(__dirname, '../../../migrations/005_add_divergence_events.sql'),
      'utf-8',
    );
    expect(rootSql).toMatch(/UNIQUE\s*\(\s*block_number\s*,\s*detected_at\s*\)/i);
  });

  it('ships a paired down migration that drops the table', () => {
    expect(downSql).toMatch(
      /DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.divergence_events\b/i,
    );
  });
});
