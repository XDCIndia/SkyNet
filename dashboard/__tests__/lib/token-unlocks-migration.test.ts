/**
 * Static guard for migration 193 — token unlock/vesting tracker (#689).
 *
 * lib/token-unlocks.ts and the /api/v1/token-unlocks routes rely on
 * skynet.token_vesting_schedules; this test verifies the migration creates it
 * with the constraints the code assumes (positive amounts, TGE ≤ total,
 * valid vesting window, interval enum) and ships a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '193_token_vesting_schedules.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '193_token_vesting_schedules.down.sql'), 'utf-8');

describe('migration 193 — token vesting schedules (#689)', () => {
  it('creates skynet.token_vesting_schedules idempotently', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.token_vesting_schedules\b/i);
  });

  it('carries the columns lib/token-unlocks.ts selects', () => {
    for (const column of [
      'token_symbol', 'label', 'chain_id', 'decimals', 'total_amount', 'tge_amount',
      'start_at', 'cliff_at', 'end_at', 'interval', 'notes', 'is_active',
      'created_at', 'updated_at',
    ]) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('constrains amounts: positive total, TGE within [0, total]', () => {
    expect(upSql).toMatch(/CHECK\s*\(\s*total_amount\s*>\s*0\s+AND\s+tge_amount\s*>=\s*0\s+AND\s+tge_amount\s*<=\s*total_amount\s*\)/i);
  });

  it('constrains the vesting window and cliff', () => {
    expect(upSql).toMatch(/CHECK\s*\(\s*end_at\s*>\s*start_at\s*\)/i);
    expect(upSql).toMatch(/cliff_at\s+IS\s+NULL\s+OR/i);
  });

  it('constrains interval to the values computeUnlockEvents supports', () => {
    expect(upSql).toMatch(/CHECK\s*\(\s*interval\s+IN\s*\(\s*'once'\s*,\s*'monthly'\s*,\s*'quarterly'\s*\)\s*\)/i);
  });

  it('indexes active schedules for timeline reads', () => {
    expect(upSql).toMatch(/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+\S+\s+ON\s+skynet\.token_vesting_schedules\s*\(\s*is_active\s*\)/i);
  });

  it('ships a paired down migration that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.token_vesting_schedules\b/i);
  });
});
