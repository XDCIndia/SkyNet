/**
 * Static guard for issue #671 — migration 201 creates the
 * skynet.chain_usage_rollups storage the ChainUsageRollups background job
 * (lib/chain-usage-rollups.ts) writes and /api/v1/chain/usage reads, and
 * ships a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '201_chain_usage_rollups.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '201_chain_usage_rollups.down.sql'), 'utf-8');

describe('migration 201 — chain usage rollups (#671)', () => {
  it('creates the rollup table with the columns the job writes', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.chain_usage_rollups\b/i
    );
    for (const column of [
      'chain_id',
      'period',
      'period_start',
      'active_addresses',
      'new_addresses',
      'tx_count',
      'computed_at',
    ]) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('constrains period to day/week/month and keys the upsert', () => {
    expect(upSql).toMatch(/CHECK\s*\(\s*period\s+IN\s*\(\s*'day',\s*'week',\s*'month'\s*\)\s*\)/i);
    expect(upSql).toMatch(/PRIMARY\s+KEY\s*\(\s*chain_id,\s*period,\s*period_start\s*\)/i);
  });

  it('indexes the period/period_start read path', () => {
    expect(upSql).toMatch(/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+idx_chain_usage_rollups_period/i);
  });

  it('rolls the table back', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.chain_usage_rollups/i);
  });
});
