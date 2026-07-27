/**
 * Regression guard for issue #369 — Missing `node_logs` Table.
 *
 * The Invalid Ancestor detector (services/background-jobs.ts, Issue #34)
 * polls skynet.node_logs, but the table originally did not exist, so the
 * detector silently no-oped. Migration 126 creates the table and migration
 * 185 later extends it for agent log shipping (#700). This test statically
 * verifies the up migration creates the table with the columns the detector
 * and ingest route need, and that a paired rollback drops it.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upPath = path.join(MIGRATIONS_DIR, '126_node_logs.up.sql');
const downPath = path.join(MIGRATIONS_DIR, '126_node_logs.down.sql');

const upSql = fs.readFileSync(upPath, 'utf-8');
const downSql = fs.readFileSync(downPath, 'utf-8');

describe('migration 126 — node_logs table (#369)', () => {
  it('creates the skynet.node_logs table', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.node_logs\b/i);
  });

  it('includes the columns required by the invalid-ancestor detector and ingest route', () => {
    const requiredColumns = ['node_id', 'log_line', 'level', 'collected_at'];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toMatch(
        new RegExp(`\\b${column}\\b`, 'i'),
      );
    }
  });

  it('references skynet.nodes so rows are cleaned up when a node is deleted', () => {
    expect(upSql).toMatch(/REFERENCES\s+skynet\.nodes\s*\(\s*id\s*\)/i);
    expect(upSql).toMatch(/ON\s+DELETE\s+CASCADE/i);
  });

  it('indexes the collected_at window and per-node scans', () => {
    expect(upSql).toMatch(/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+idx_node_logs_collected_at/i);
    expect(upSql).toMatch(/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+idx_node_logs_node_collected/i);
  });

  it('provides a paired down migration that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.node_logs/i);
  });
});
