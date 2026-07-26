/**
 * Static guard for migration 153 — decentralization index snapshots (#434).
 *
 * /api/cron/decentralization-snapshot upserts into
 * skynet.decentralization_snapshots and /api/v1/network/decentralization
 * reads it back for the historical trend; this test verifies the migration
 * creates the table with the columns both routes rely on, a daily idempotency
 * key, and ships a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '153_decentralization_snapshots.up.sql'),
  'utf-8'
);
const downSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '153_decentralization_snapshots.down.sql'),
  'utf-8'
);

describe('migration 153 — decentralization_snapshots table (#434)', () => {
  it('creates skynet.decentralization_snapshots', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.decentralization_snapshots\b/i,
    );
  });

  it('provides every column written or read by the decentralization routes', () => {
    const requiredColumns = [
      'snapshot_day',
      'snapshot_at',
      'masternode_count',
      'total_stake_xdc',
      'nakamoto_coefficient',
      'supermajority_coefficient',
      'stake_gini',
      'geo_hhi',
      'geo_top_country',
      'geo_top_country_share',
      'asn_hhi',
      'top_asn',
      'top_asn_share',
      'client_count',
      'dominant_client',
      'dominant_client_share',
      'censorship_score',
      'peers_counted',
      'nodes_counted',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('enforces one row per day for idempotent upserts', () => {
    expect(upSql).toMatch(/UNIQUE\s*\(\s*snapshot_day\s*\)/i);
  });

  it('indexes snapshot_day for trend range queries', () => {
    expect(upSql).toMatch(
      /CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+\S+\s+ON\s+skynet\.decentralization_snapshots\s*\(\s*snapshot_day/i,
    );
  });

  it('ships a paired down migration that drops the table', () => {
    expect(downSql).toMatch(
      /DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.decentralization_snapshots\b/i,
    );
  });
});
