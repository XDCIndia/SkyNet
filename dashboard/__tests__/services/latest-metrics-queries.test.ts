import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

// #1092 / #1093 — static guards on SQL shape (no DB).
const read = (p: string) => readFileSync(join(__dirname, '../..', p), 'utf8');

describe('latest-metrics queries are bounded (#1092)', () => {
  for (const f of ['services/background-jobs.ts', 'app/api/v1/masternodes/[address]/node/route.ts']) {
    it(`${f} uses LATERAL ... LIMIT 1 with a collected_at bound`, () => {
      // #1097: both queries now live in the query modules. For the masternode
      // route, check only its own exported SQL constant, not the whole module.
      const src =
        f === 'services/background-jobs.ts'
          ? read('lib/db/queries/node-metrics-internal.ts')
          : read('lib/db/queries/node-metrics.ts')
              .split('export const V1_MASTERNODE_NODE_LATEST_METRICS_SQL')[1]!
              .split('\nexport ')[0]!;
      expect(src).toMatch(/JOIN LATERAL/);
      expect(src).toMatch(/collected_at > NOW\(\) - INTERVAL/);
      expect(src).toMatch(/LIMIT 1/);
    });
  }
});

describe('fleet/status peak raw tail has a 24h floor', () => {
  it('V1_FLEET_STATUS_COUNTS_SQL cannot scan raw node_metrics past 24h when the rollup is stale', () => {
    const sql = read('lib/db/queries/node-metrics.ts')
      .split('export const V1_FLEET_STATUS_COUNTS_SQL')[1]!
      .split('\nexport ')[0]!;
    expect(sql).toMatch(/GREATEST\([\s\S]*MAX\(bucket\)[\s\S]*NOW\(\) - INTERVAL '24 hours'/);
  });
});

describe('divergence insert dedupes (#1093)', () => {
  it('every block_divergence_events insert is guarded by WHERE NOT EXISTS', () => {
    const inserts = read('services/background-jobs.ts').split('INSERT INTO skynet.block_divergence_events').slice(1);
    expect(inserts.length).toBeGreaterThan(0);
    for (const i of inserts) expect(i.slice(0, 600)).toMatch(/WHERE NOT EXISTS/);
  });
});
