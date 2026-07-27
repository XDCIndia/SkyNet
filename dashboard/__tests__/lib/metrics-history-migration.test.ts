/**
 * Regression guard for issue #365 — Missing metrics_history Table.
 *
 * The unified telemetry service (services/unified-telemetry.ts) appends
 * normalised samples to skynet.metrics_history after updating skynet.nodes.
 * This test statically verifies that migration 212 creates the table with
 * every column the service writes, references skynet.nodes, and ships a
 * paired rollback migration.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upPath = path.join(MIGRATIONS_DIR, '212_metrics_history.up.sql');
const downPath = path.join(MIGRATIONS_DIR, '212_metrics_history.down.sql');

const upSql = fs.readFileSync(upPath, 'utf-8');
const downSql = fs.readFileSync(downPath, 'utf-8');

describe('migration 212 — metrics_history table (#365)', () => {
  it('creates skynet.metrics_history', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.metrics_history\b/i,
    );
  });

  it('provides every column written by unified-telemetry.ts', () => {
    const requiredColumns = [
      'node_id',
      'block_height',
      'peer_count',
      'sync_percent',
      'cpu_percent',
      'memory_percent',
      'disk_percent',
      'recorded_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('references skynet.nodes(id) for referential integrity', () => {
    expect(upSql).toMatch(/REFERENCES\s+skynet\.nodes\s*\(\s*id\s*\)/i);
  });

  it('indexes the time-series lookup pattern (node_id, recorded_at)', () => {
    expect(upSql).toMatch(/idx_metrics_history_node_recorded/i);
  });

  it('ships a paired down migration that drops the table', () => {
    expect(downSql).toMatch(
      /DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.metrics_history\b/i,
    );
  });
});
