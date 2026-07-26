/**
 * Static guard for issue #743 — migration 171 creates the
 * skynet.masternode_lifecycle table the lifecycle tracker
 * (lib/masternode-lifecycle.ts) and the /api/v1/masternodes/lifecycle route
 * rely on: one row per candidate address, the stored unlock_at behind the
 * 30-day countdown, the status CHECK constraint covering the full lifecycle,
 * plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '171_masternode_lifecycle.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '171_masternode_lifecycle.down.sql'), 'utf-8');

describe('migration 171 — masternode_lifecycle table (#743)', () => {
  it('creates skynet.masternode_lifecycle', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.masternode_lifecycle\b/i
    );
  });

  it('provides every column written by the lifecycle tracker', () => {
    const requiredColumns = [
      'id',
      'address',
      'owner',
      'operator_slug',
      'stake_wei',
      'resigned_at',
      'unlock_at',
      'status',
      'withdrawn_at',
      'created_at',
      'updated_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('enforces one lifecycle row per address (idempotent re-resignation)', () => {
    expect(upSql).toMatch(/address\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i);
  });

  it('constrains status to the lifecycle states', () => {
    expect(upSql).toMatch(
      /CHECK\s*\(\s*status\s+IN\s*\(\s*'unbonding'\s*,\s*'withdrawable'\s*,\s*'withdrawn'\s*,\s*'cancelled'\s*\)\s*\)/i
    );
  });

  it('stores wei stakes in a NUMERIC(78,0) column', () => {
    expect(upSql).toMatch(/stake_wei\s+NUMERIC\(78,0\)/i);
  });

  it('indexes status + unlock_at for the countdown/completion queries', () => {
    expect(upSql).toMatch(
      /CREATE\s+INDEX[\s\S]*ON\s+skynet\.masternode_lifecycle\s*\(\s*status\s*,\s*unlock_at\s*\)/i
    );
  });

  it('ships a paired down migration that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.masternode_lifecycle/i);
  });
});
