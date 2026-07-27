/**
 * Regression guard for issue #364 — Missing container_health Table.
 *
 * The container health checker (services/health-checker.ts) persists per-node
 * container health state so it can detect healthy/unhealthy transitions and
 * fire alerts. Its upsert uses ON CONFLICT (node_id), which requires a unique
 * constraint on node_id. This test verifies that migration 124 creates the
 * table with the expected columns and a paired rollback migration.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upPath = path.join(MIGRATIONS_DIR, '124_container_health.up.sql');
const downPath = path.join(MIGRATIONS_DIR, '124_container_health.down.sql');

const upSql = fs.readFileSync(upPath, 'utf-8');
const downSql = fs.readFileSync(downPath, 'utf-8');

describe('migration 124 — container_health table (#364)', () => {
  it('creates skynet.container_health', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.container_health\b/i,
    );
  });

  it('has a single row per node via PRIMARY KEY or UNIQUE(node_id)', () => {
    const hasPrimaryKey = /node_id\s+.*PRIMARY\s+KEY/i.test(upSql);
    const hasUnique = /UNIQUE\s*\(\s*node_id\s*\)/i.test(upSql);
    expect(hasPrimaryKey || hasUnique).toBe(true);
  });

  it('provides every column read/written by health-checker.ts', () => {
    const requiredColumns = [
      'node_id',
      'container_name',
      'health_status',
      'previous_status',
      'fail_streak',
      'checked_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('constrains health_status to the statuses used by the checker', () => {
    expect(upSql).toMatch(/CHECK\s*\(\s*health_status\s+IN\s*\(\s*'healthy'/i);
  });

  it('ships a paired down migration that drops the table', () => {
    expect(downSql).toMatch(
      /DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.container_health\b/i,
    );
  });
});
