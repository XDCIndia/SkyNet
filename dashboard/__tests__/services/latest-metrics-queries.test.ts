import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

// #1092 / #1093 — static guards on SQL shape (no DB).
const read = (p: string) => readFileSync(join(__dirname, '../..', p), 'utf8');

describe('latest-metrics queries are bounded (#1092)', () => {
  for (const f of ['services/background-jobs.ts', 'app/api/v1/masternodes/[address]/node/route.ts']) {
    it(`${f} uses LATERAL ... LIMIT 1 with a collected_at bound`, () => {
      // #1097: background-jobs' node_metrics SQL now lives in the query module.
      const src = read(f === 'services/background-jobs.ts' ? 'lib/db/queries/node-metrics-internal.ts' : f);
      expect(src).toMatch(/JOIN LATERAL/);
      expect(src).toMatch(/collected_at > NOW\(\) - INTERVAL/);
      expect(src).toMatch(/LIMIT 1/);
    });
  }
});

describe('divergence insert dedupes (#1093)', () => {
  it('every block_divergence_events insert is guarded by WHERE NOT EXISTS', () => {
    const inserts = read('services/background-jobs.ts').split('INSERT INTO skynet.block_divergence_events').slice(1);
    expect(inserts.length).toBeGreaterThan(0);
    for (const i of inserts) expect(i.slice(0, 600)).toMatch(/WHERE NOT EXISTS/);
  });
});
