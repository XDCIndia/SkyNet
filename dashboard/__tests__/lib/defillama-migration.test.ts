/**
 * Static guard for migration 195 — peer-chain fundamentals comparables (#678).
 *
 * /api/cron/peer-fundamentals upserts into skynet.peer_chain_fundamentals and
 * /api/v1/analytics/peer-fundamentals reads it back for comparables
 * analytics; this test verifies the migration creates the table with the
 * columns both routes rely on, a per-chain daily idempotency key, and ships
 * a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '195_peer_chain_fundamentals.up.sql'),
  'utf-8'
);
const downSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '195_peer_chain_fundamentals.down.sql'),
  'utf-8'
);

describe('migration 195 — peer_chain_fundamentals table (#678)', () => {
  it('creates skynet.peer_chain_fundamentals', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.peer_chain_fundamentals\b/i,
    );
  });

  it('provides every column written or read by the peer-fundamentals routes', () => {
    const requiredColumns = [
      'snapshot_day',
      'snapshot_at',
      'chain',
      'tvl_usd',
      'tvl_rank',
      'share_of_peer_tvl',
      'tvl_vs_median',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('enforces one row per chain per day for idempotent upserts', () => {
    expect(upSql).toMatch(/UNIQUE\s*\(\s*snapshot_day\s*,\s*chain\s*\)/i);
  });

  it('indexes snapshot_day for trend range queries', () => {
    expect(upSql).toMatch(
      /CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+\S+\s+ON\s+skynet\.peer_chain_fundamentals\s*\(\s*snapshot_day/i,
    );
  });

  it('ships a paired down migration that drops the table', () => {
    expect(downSql).toMatch(
      /DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.peer_chain_fundamentals\b/i,
    );
  });
});
