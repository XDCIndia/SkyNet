/**
 * Static guard for issue #676 — migration 204 creates the
 * skynet.exchange_wallets / exchange_reserve_snapshots / whale_flow_events /
 * dormancy_watches / exchange_flow_state storage the ExchangeFlowsPoller and
 * the /api/v1/exchange-flows routes rely on, with the dedup indexes behind
 * the routes' ON CONFLICT clauses, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '204_exchange_flows.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '204_exchange_flows.down.sql'), 'utf-8');

describe('migration 204 — exchange reserve / whale-flow / dormancy tables (#676)', () => {
  it('creates all five tables in the skynet schema', () => {
    for (const table of [
      'exchange_wallets',
      'exchange_reserve_snapshots',
      'whale_flow_events',
      'dormancy_watches',
      'exchange_flow_state',
    ]) {
      expect(upSql, `missing table ${table}`).toMatch(
        new RegExp(`CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+skynet\\.${table}\\b`, 'i')
      );
    }
  });

  it('provides every exchange_wallets column read or written by the poller', () => {
    const requiredColumns = [
      'address',
      'label',
      'exchange',
      'chain_id',
      'reserve_drop_threshold_pct',
      'whale_threshold_wei',
      'severity',
      'is_active',
      'last_balance_wei',
      'last_balance_at',
      'last_checked_block',
      'last_error',
      'consecutive_failures',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('provides every dormancy_watches column read or written by the poller', () => {
    const requiredColumns = [
      'address',
      'label',
      'chain_id',
      'dormant_after_days',
      'min_amount_wei',
      'severity',
      'is_active',
      'last_active_block',
      'last_active_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('adds the dedup indexes behind the routes ON CONFLICT clauses', () => {
    expect(upSql).toMatch(/idx_exchange_wallets_dedup[\s\S]*chain_id\s*,\s*lower\(address\)/i);
    expect(upSql).toMatch(/idx_dormancy_watches_dedup[\s\S]*chain_id\s*,\s*lower\(address\)/i);
    expect(upSql).toMatch(/idx_whale_flow_events_dedup[\s\S]*chain_id\s*,\s*tx_hash\s*,\s*flow_type/i);
  });

  it('constrains addresses, severities, thresholds and flow types', () => {
    expect(upSql).toMatch(/address\s*~\s*'\^0x\[0-9a-fA-F\]\{40\}\$'/i);
    expect(upSql).toMatch(/tx_hash\s*~\s*'\^0x\[0-9a-fA-F\]\{64\}\$'/i);
    expect(upSql).toMatch(/severity\s+IN\s*\('critical',\s*'warning',\s*'info'\)/i);
    expect(upSql).toMatch(/reserve_drop_threshold_pct\s*>=\s*0\s+AND\s+reserve_drop_threshold_pct\s*<=\s*100/i);
    expect(upSql).toMatch(/flow_type\s+IN\s*\('exchange_inflow',\s*'exchange_outflow',\s*'whale_transfer'\)/i);
    expect(upSql).toMatch(/dormant_after_days\s*>\s*0/i);
  });

  it('holds full uint256 amounts in NUMERIC(78,0) columns', () => {
    expect(upSql).toMatch(/whale_threshold_wei\s+NUMERIC\(78,0\)/i);
    expect(upSql).toMatch(/last_balance_wei\s+NUMERIC\(78,0\)/i);
    expect(upSql).toMatch(/amount_wei\s+NUMERIC\(78,0\)/i);
    expect(upSql).toMatch(/min_amount_wei\s+NUMERIC\(78,0\)/i);
    expect(upSql).toMatch(/balance_wei\s+NUMERIC\(78,0\)/i);
  });

  it('cascades reserve snapshots on wallet delete but keeps whale-flow history', () => {
    expect(upSql).toMatch(/exchange_reserve_snapshots[\s\S]*ON DELETE CASCADE/i);
    expect(upSql).toMatch(/exchange_wallet_id\s+BIGINT\s+REFERENCES[\s\S]*ON DELETE SET NULL/i);
  });

  it('ships a paired down migration that drops every table', () => {
    for (const table of [
      'exchange_wallets',
      'exchange_reserve_snapshots',
      'whale_flow_events',
      'dormancy_watches',
      'exchange_flow_state',
    ]) {
      expect(downSql, `missing drop for ${table}`).toMatch(
        new RegExp(`DROP\\s+TABLE\\s+IF\\s+EXISTS\\s+skynet\\.${table}`, 'i')
      );
    }
  });
});
