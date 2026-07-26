/**
 * Static guard for migration 168 — developer activity snapshots (#757).
 *
 * /api/cron/developer-activity upserts into
 * skynet.developer_activity_snapshots and /api/v1/analytics/developer-activity
 * reads it back for the dashboard timeline; this test verifies the migration
 * creates the table with the columns both routes rely on, a daily idempotency
 * key, and ships a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '168_developer_activity_snapshots.up.sql'),
  'utf-8'
);
const downSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '168_developer_activity_snapshots.down.sql'),
  'utf-8'
);

describe('migration 168 — developer_activity_snapshots table (#757)', () => {
  it('creates skynet.developer_activity_snapshots', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.developer_activity_snapshots\b/i,
    );
  });

  it('provides every column written or read by the developer-activity routes', () => {
    const requiredColumns = [
      'snapshot_day',
      'snapshot_at',
      'org',
      'commits',
      'active_developers',
      'repos_tracked',
      'repos_active',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('enforces one row per day for idempotent upserts', () => {
    expect(upSql).toMatch(/UNIQUE\s*\(\s*snapshot_day\s*\)/i);
  });

  it('indexes snapshot_day for trend range queries', () => {
    expect(upSql).toMatch(
      /CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+\S+\s+ON\s+skynet\.developer_activity_snapshots\s*\(\s*snapshot_day/i,
    );
  });

  it('ships a paired down migration that drops the table', () => {
    expect(downSql).toMatch(
      /DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.developer_activity_snapshots\b/i,
    );
  });
});
