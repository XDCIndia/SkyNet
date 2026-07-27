/**
 * Static guard for migration 188 — tx impact simulation previews (#688).
 *
 * lib/tx-simulation.ts and the /api/v1/alerts/[id]/simulations routes rely on
 * skynet.alert_tx_simulations; this test verifies the migration creates the
 * table with the constraints the code assumes, and ships a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '188_alert_tx_simulations.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '188_alert_tx_simulations.down.sql'), 'utf-8');

describe('migration 188 — alert tx simulations (#688)', () => {
  it('creates skynet.alert_tx_simulations keyed to alerts with cascade delete', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.alert_tx_simulations\b/i);
    expect(upSql).toMatch(/alert_id\s+BIGINT\s+NOT\s+NULL\s+REFERENCES\s+skynet\.alerts\(id\)\s+ON\s+DELETE\s+CASCADE/i);
  });

  it('constrains status to completed / unavailable / failed', () => {
    expect(upSql).toMatch(/CHECK\s*\(\s*status\s+IN\s*\(\s*'completed'\s*,\s*'unavailable'\s*,\s*'failed'\s*\)/i);
  });

  it('constrains triggered_by to auto / manual', () => {
    expect(upSql).toMatch(/CHECK\s*\(\s*triggered_by\s+IN\s*\(\s*'auto'\s*,\s*'manual'\s*\)/i);
  });

  it('carries the tx hash, impact result, summary, latency and failure columns', () => {
    for (const column of ['tx_hash', 'chain_id', 'result', 'summary', 'duration_ms', 'error']) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
    expect(upSql).toMatch(/result\s+JSONB\s+NOT\s+NULL\s+DEFAULT\s*'\{\}'/i);
  });

  it('indexes simulations per alert (newest first) and per transaction', () => {
    expect(upSql).toMatch(/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+\S+\s+ON\s+skynet\.alert_tx_simulations\s*\(\s*alert_id\s*,\s*created_at\s+DESC\s*\)/i);
    expect(upSql).toMatch(/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+\S+\s+ON\s+skynet\.alert_tx_simulations\s*\(\s*tx_hash\s*\)/i);
  });

  it('ships a paired down migration that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.alert_tx_simulations\b/i);
  });
});
