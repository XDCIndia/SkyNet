/**
 * Static guard for issue #758 — migration 163 creates the
 * skynet.treasury_wallets storage the treasury watch poller and the
 * /api/v1/treasury routes rely on, with the dedup index behind the
 * insert's ON CONFLICT clause, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '163_treasury_wallets.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '163_treasury_wallets.down.sql'), 'utf-8');

describe('migration 163 — treasury_wallets table (#758)', () => {
  it('creates skynet.treasury_wallets', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.treasury_wallets\b/i
    );
  });

  it('provides every column read or written by the poller', () => {
    const requiredColumns = [
      'address',
      'label',
      'chain_id',
      'wallet_type',
      'outflow_threshold_wei',
      'severity',
      'is_active',
      'last_balance_wei',
      'last_balance_at',
      'owners',
      'threshold',
      'modules',
      'guard',
      'last_config_change_at',
      'last_checked_block',
      'last_error',
      'consecutive_failures',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('adds the dedup index behind the route ON CONFLICT clause', () => {
    expect(upSql).toMatch(/chain_id\s*,\s*lower\(address\)/i);
  });

  it('constrains address, wallet type, severity and the outflow threshold', () => {
    expect(upSql).toMatch(/address\s*~\s*'\^0x\[0-9a-fA-F\]\{40\}\$'/i);
    expect(upSql).toMatch(/wallet_type\s+IN\s*\('safe',\s*'eoa'\)/i);
    expect(upSql).toMatch(/severity\s+IN\s*\('critical',\s*'warning',\s*'info'\)/i);
    expect(upSql).toMatch(/outflow_threshold_wei\s*>=\s*0/i);
  });

  it('holds full uint256 balances and thresholds in NUMERIC(78,0) columns', () => {
    expect(upSql).toMatch(/outflow_threshold_wei\s+NUMERIC\(78,0\)/i);
    expect(upSql).toMatch(/last_balance_wei\s+NUMERIC\(78,0\)/i);
  });

  it('ships a paired down migration that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.treasury_wallets/i);
  });
});
