/**
 * Static guard for issue #730 — migration 181 creates the
 * skynet.node_config_drift + skynet.node_config_drift_history storage the
 * heartbeat route and the /api/v1/nodes/[id]/config-drift and
 * /api/v1/fleet/config-drift endpoints rely on, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '181_config_drift.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '181_config_drift.down.sql'), 'utf-8');

describe('migration 181 — config drift tables (#730)', () => {
  it('creates skynet.node_config_drift as the per-node latest status', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.node_config_drift\b/i
    );
  });

  it('creates skynet.node_config_drift_history for the audit trail', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.node_config_drift_history\b/i
    );
  });

  it('provides every column written by recordConfigDrift', () => {
    const requiredColumns = [
      'node_id',
      'baseline_version',
      'role',
      'ok',
      'items',
      'checked_at',
      'updated_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('keys the latest status one-row-per-node with cascade cleanup', () => {
    expect(upSql).toMatch(/node_id\s+UUID\s+PRIMARY\s+KEY/i);
    expect(upSql).toMatch(/REFERENCES\s+skynet\.nodes\(id\)\s+ON\s+DELETE\s+CASCADE/i);
  });

  it('keeps the last-checked timestamp separate from the receipt timestamp', () => {
    // checked_at = agent-side check time, updated_at/recorded_at = dashboard
    // receipt time — the acceptance criteria require last-checked visibility.
    expect(upSql).toMatch(/checked_at\s+TIMESTAMPTZ\s+NOT\s+NULL/i);
    expect(upSql).toMatch(/updated_at\s+TIMESTAMPTZ\s+NOT\s+NULL\s+DEFAULT\s+NOW\(\)/i);
  });

  it('indexes history per node and the drifted fleet view', () => {
    expect(upSql).toMatch(/idx_config_drift_history_node/i);
    expect(upSql).toMatch(/WHERE\s+ok\s*=\s*false/i);
  });

  it('drops both tables on rollback', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.node_config_drift_history/i);
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.node_config_drift\b/i);
  });
});
