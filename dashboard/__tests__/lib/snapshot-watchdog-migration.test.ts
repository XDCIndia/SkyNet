/**
 * Static guard for issue #728 — migration 138 creates the
 * skynet.snapshot_watchdog storage the SnapshotWatchdog job and the
 * /api/v1/snapshots route rely on, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '138_snapshot_watchdog.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '138_snapshot_watchdog.down.sql'), 'utf-8');

describe('migration 138 — snapshot_watchdog table (#728)', () => {
  it('creates skynet.snapshot_watchdog', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.snapshot_watchdog\b/i
    );
  });

  it('provides every column written by the watchdog upsert', () => {
    const requiredColumns = [
      'endpoint',
      'url',
      'reachable',
      'last_modified_at',
      'size_bytes',
      'previous_size_bytes',
      'status',
      'checked_at',
      'last_error',
      'updated_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('uses endpoint as the primary key behind the job ON CONFLICT clause', () => {
    expect(upSql).toMatch(/endpoint\s+TEXT\s+PRIMARY\s+KEY/i);
  });

  it('ships a paired down migration that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.snapshot_watchdog/i);
  });
});
