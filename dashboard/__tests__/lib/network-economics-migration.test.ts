/**
 * Static guard for migration 200 — network fee/revenue economics + price
 * overlay (#674).
 *
 * /api/cron/network-economics upserts into skynet.xdc_price_daily and
 * skynet.network_economics_daily, and /api/v1/economics +
 * /api/v1/economics/price read them back; this test verifies the migration
 * creates both tables with the columns those routes rely on, per-day
 * idempotency keys, and ships a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '200_network_economics.up.sql'),
  'utf-8'
);
const downSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '200_network_economics.down.sql'),
  'utf-8'
);

describe('migration 200 — xdc_price_daily table (#674)', () => {
  it('creates skynet.xdc_price_daily', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.xdc_price_daily\b/i,
    );
  });

  it('provides every column written or read by the economics routes', () => {
    const requiredColumns = [
      'price_day',
      'price_usd',
      'market_cap_usd',
      'volume_24h_usd',
      'source',
      'snapshot_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('enforces one row per day for idempotent upserts', () => {
    expect(upSql).toMatch(/UNIQUE\s*\(\s*price_day\s*\)/i);
  });

  it('indexes price_day for overlay range queries', () => {
    expect(upSql).toMatch(
      /CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+\S+\s+ON\s+skynet\.xdc_price_daily\s*\(\s*price_day/i,
    );
  });
});

describe('migration 200 — network_economics_daily table (#674)', () => {
  it('creates skynet.network_economics_daily', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.network_economics_daily\b/i,
    );
  });

  it('provides every column written or read by the economics routes', () => {
    const requiredColumns = [
      'day',
      'epoch_start',
      'epoch_end',
      'block_count',
      'tx_count',
      'gas_used',
      'avg_gas_price_gwei',
      'fees_xdc',
      'fees_usd',
      'rewards_xdc',
      'rewards_usd',
      'burned_xdc',
      'burned_usd',
      'net_issuance_xdc',
      'price_usd',
      'computed_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('enforces one row per day for idempotent upserts', () => {
    expect(upSql).toMatch(/UNIQUE\s*\(\s*day\s*\)/i);
  });

  it('indexes day for dashboard range queries', () => {
    expect(upSql).toMatch(
      /CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+\S+\s+ON\s+skynet\.network_economics_daily\s*\(\s*day/i,
    );
  });
});

describe('migration 200 — rollback (#674)', () => {
  it('ships a paired down migration that drops both tables', () => {
    expect(downSql).toMatch(
      /DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.network_economics_daily\b/i,
    );
    expect(downSql).toMatch(
      /DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.xdc_price_daily\b/i,
    );
  });
});
