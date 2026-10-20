/**
 * #1174 — block_perf parsing, SQL helpers, route and migration 280.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'path';
import { parseBlockPerf } from '@/lib/block-perf';
import { insertExecMetrics, EXEC_METRICS_PERCENTILES_SQL } from '@/lib/db/queries/node-exec-metrics';
import { GET } from '@/app/api/v1/nodes/[id]/exec-metrics/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

const NODE = '550e8400-e29b-41d4-a716-446655440000';

describe('parseBlockPerf', () => {
  it('returns [] for non-arrays', () => {
    expect(parseBlockPerf(undefined)).toEqual([]);
    expect(parseBlockPerf({})).toEqual([]);
  });

  it('keeps valid samples and drops unknown/invalid ones', () => {
    const out = parseBlockPerf([
      { client: 'Geth', block_number: 12.9, exec_ms: 3.2, mgas_per_sec: 30, ts: '2026-10-20T00:00:00Z' },
      { client: 'erigon', mgas_per_sec: 18.4 },
      { client: 'reth' }, // nothing measured
      { client: 'bad client!', exec_ms: 1 },
      { client: 'geth', exec_ms: -4, mgas_per_sec: 1e9 }, // out of range
      'junk',
    ]);
    expect(out).toEqual([
      { client: 'geth', block_number: 12, exec_ms: 3.2, mgas_per_sec: 30, ts: '2026-10-20T00:00:00Z' },
      { client: 'erigon', mgas_per_sec: 18.4 },
    ]);
  });

  it('caps the batch at 20 samples', () => {
    const many = Array.from({ length: 50 }, () => ({ client: 'geth', mgas_per_sec: 1 }));
    expect(parseBlockPerf(many)).toHaveLength(20);
  });
});

describe('insertExecMetrics', () => {
  it('does nothing without samples', async () => {
    const q = vi.fn();
    expect(await insertExecMetrics(q, NODE, [])).toBe(0);
    expect(q).not.toHaveBeenCalled();
  });

  it('sends column arrays with nulls for unmeasured fields', async () => {
    const q = vi.fn().mockResolvedValue({ rows: [], rowCount: 2 });
    const now = new Date('2026-10-20T00:00:00Z');
    const n = await insertExecMetrics(q, NODE, [{ client: 'geth', exec_ms: 2 }, { client: 'erigon', mgas_per_sec: 9, block_number: 5 }], now);
    expect(n).toBe(2);
    const params = q.mock.calls[0]![1] as unknown[];
    expect(params[0]).toBe(NODE);
    expect(params[2]).toEqual(['geth', 'erigon']);
    expect(params[3]).toEqual([null, 5]);
    expect(params[4]).toEqual([2, null]);
    expect(params[5]).toEqual([null, 9]);
  });

  it('percentile SQL groups by client with p50 and p95', () => {
    expect(EXEC_METRICS_PERCENTILES_SQL).toMatch(/percentile_cont\(0\.5\)/);
    expect(EXEC_METRICS_PERCENTILES_SQL).toMatch(/percentile_cont\(0\.95\)/);
    expect(EXEC_METRICS_PERCENTILES_SQL).toMatch(/GROUP BY m\.client/);
  });
});

describe('GET /api/v1/nodes/[id]/exec-metrics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockReset();
  });
  const params = (id: string) => ({ params: Promise.resolve({ id }) }) as any;

  it('rejects a non-UUID id', async () => {
    const res = await GET(createMockRequest('GET', 'http://localhost/api/v1/nodes/x/exec-metrics'), params('x'));
    expect(res.status).toBe(400);
  });

  it('returns node and fleet percentiles plus series', async () => {
    const row = { client: 'geth', samples: 3, nodes: 1, mgas_p50: 30, mgas_p95: 40, exec_ms_p50: 3, exec_ms_p95: 5 };
    mockQuery
      .mockResolvedValueOnce({ rows: [row] })
      .mockResolvedValueOnce({ rows: [{ ...row, nodes: 4 }] })
      .mockResolvedValueOnce({ rows: [{ ts: 't', client: 'geth', mgas_per_sec: 30 }] });
    const res = await GET(createMockRequest('GET', `http://localhost/api/v1/nodes/${NODE}/exec-metrics`), params(NODE));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.node[0].mgas_p50).toBe(30);
    expect(body.data.fleet[0].nodes).toBe(4);
    expect(body.data.series).toHaveLength(1);
  });

  it('is empty when migration 280 is not applied', async () => {
    mockQuery.mockRejectedValue(new Error('relation "skynet.node_exec_metrics" does not exist'));
    const res = await GET(createMockRequest('GET', `http://localhost/api/v1/nodes/${NODE}/exec-metrics`), params(NODE));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.node).toEqual([]);
  });
});

describe('migration 280', () => {
  const dir = path.resolve(__dirname, '../../migrations');
  it('is idempotent and reversible', () => {
    const up = readFileSync(path.join(dir, '280_node_exec_metrics.up.sql'), 'utf8');
    const down = readFileSync(path.join(dir, '280_node_exec_metrics.down.sql'), 'utf8');
    expect(up).toMatch(/CREATE TABLE IF NOT EXISTS skynet\.node_exec_metrics/);
    expect(up.match(/CREATE INDEX/g)!.every(() => /IF NOT EXISTS/.test(up))).toBe(true);
    expect(down).toMatch(/DROP TABLE IF EXISTS skynet\.node_exec_metrics/);
  });
});
