/**
 * Regression guard for issue #368 — Missing Consensus Scoring Tables.
 *
 * lib/consensus-scoring.ts (consumed by app/api/v1/consensus/route.ts)
 * queries five skynet.* tables that previously existed only in a repo-root
 * migrations/006_add_consensus_scoring.sql file, which the dashboard migration
 * runner (lib/db/migrate.ts) never applied. (That dead repo-root migrations/
 * directory was removed in #453.) This test statically verifies
 * that migration 127 creates every table the scoring code touches, with the
 * UNIQUE(network_id, recorded_at) constraint its ON CONFLICT clause needs,
 * and that a paired rollback migration drops them again.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upPath = path.join(MIGRATIONS_DIR, '127_consensus_scoring_tables.up.sql');
const downPath = path.join(MIGRATIONS_DIR, '127_consensus_scoring_tables.down.sql');

const upSql = fs.readFileSync(upPath, 'utf-8');
const downSql = fs.readFileSync(downPath, 'utf-8');

// Tables queried by lib/consensus-scoring.ts
const REQUIRED_TABLES = [
  'consensus_metrics',
  'consensus_health_scores',
  'masternode_history',
  'masternode_metrics',
  'masternode_scores',
];

describe('migration 127 — consensus scoring tables (#368)', () => {
  it('creates every table required by lib/consensus-scoring.ts', () => {
    for (const table of REQUIRED_TABLES) {
      const createTable = new RegExp(
        `CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+skynet\\.${table}\\b`,
        'i',
      );
      expect(createTable.test(upSql), `missing CREATE TABLE for skynet.${table}`).toBe(true);
    }
  });

  it('adds UNIQUE(network_id, recorded_at) on consensus_health_scores', () => {
    // storeConsensusHealthScore() relies on this constraint for its
    // ON CONFLICT (network_id, recorded_at) upsert.
    expect(upSql).toMatch(/UNIQUE\s*\(\s*network_id\s*,\s*recorded_at\s*\)/i);
  });

  it('provides the columns read by the scoring queries', () => {
    const requiredColumns = [
      'overall_score',
      'epoch_participation_score',
      'vote_propagation_score',
      'masternode_stability_score',
      'uptime_percentage',
      'blocks_signed',
      'block_opportunities',
      'avg_vote_latency_ms',
      'qc_participation_rate',
      'avg_peer_count',
      'total_score',
      'tier',
      'masternode_set',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('ships a paired down migration that drops the tables', () => {
    for (const table of REQUIRED_TABLES) {
      const dropTable = new RegExp(`DROP\\s+TABLE\\s+IF\\s+EXISTS\\s+skynet\\.${table}\\b`, 'i');
      expect(dropTable.test(downSql), `down migration missing DROP for skynet.${table}`).toBe(true);
    }
  });
});
