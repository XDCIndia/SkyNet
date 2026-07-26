/**
 * Regression tests for #448 — network_health aggregates were inflated by an
 * N² cross join between the latest_metrics and node_health CTEs.
 *
 * The aggregation now runs in the pure aggregateNetworkHealth() function over
 * one row per node, so these tests pin total_nodes === distinct node count.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const queryMock = vi.fn();

vi.mock('@/lib/db', () => ({
  query: (...args: unknown[]) => queryMock(...args),
  withTransaction: vi.fn(),
}));

vi.mock('@/lib/prometheus', () => ({
  queryPrometheus: vi.fn(),
  PROMETHEUS_QUERIES: {},
}));

vi.mock('@/lib/public-host', () => ({
  resolveTimeHostError: vi.fn(),
}));

import {
  aggregateNetworkHealth,
  calculateNetworkHealth,
  type NetworkHealthNodeRow,
} from '@/lib/collector';

function node(partial: Partial<NetworkHealthNodeRow>): NetworkHealthNodeRow {
  return {
    health_status: 'healthy',
    block_height: 100,
    sync_percent: 100,
    peer_count: 5,
    rpc_latency_ms: 100,
    ...partial,
  };
}

describe('aggregateNetworkHealth', () => {
  it('counts one row per node — total_nodes equals N, not N² (#448)', () => {
    const rows = Array.from({ length: 7 }, () => node({}));
    const agg = aggregateNetworkHealth(rows);
    expect(agg.total_nodes).toBe(7);
    expect(agg.healthy_nodes).toBe(7);
  });

  it('sums peer counts once per node, not multiplied by N (#448)', () => {
    const rows = [
      node({ peer_count: 10 }),
      node({ peer_count: 20 }),
      node({ peer_count: 30 }),
    ];
    const agg = aggregateNetworkHealth(rows);
    expect(agg.total_nodes).toBe(3);
    expect(agg.total_peers).toBe(60); // not 180
  });

  it('buckets health statuses correctly', () => {
    const rows = [
      node({ health_status: 'healthy' }),
      node({ health_status: 'healthy' }),
      node({ health_status: 'degraded' }),
      node({ health_status: 'offline' }),
    ];
    const agg = aggregateNetworkHealth(rows);
    expect(agg).toMatchObject({
      total_nodes: 4,
      healthy_nodes: 2,
      degraded_nodes: 1,
      offline_nodes: 1,
    });
  });

  it('computes block height and latency aggregates', () => {
    const rows = [
      node({ block_height: 100, rpc_latency_ms: 100, sync_percent: 100 }),
      node({ block_height: 102, rpc_latency_ms: 200, sync_percent: 90 }),
    ];
    const agg = aggregateNetworkHealth(rows);
    expect(agg.avg_block_height).toBe(101);
    expect(agg.max_block_height).toBe(102);
    expect(agg.avg_sync_percent).toBe(95);
    expect(agg.avg_rpc_latency_ms).toBe(150);
  });

  it('coerces string values returned by the pg driver (bigint/numeric)', () => {
    const rows = [
      node({ block_height: '1000', peer_count: '12', sync_percent: '99.5', rpc_latency_ms: '250' }),
    ];
    const agg = aggregateNetworkHealth(rows);
    expect(agg.total_peers).toBe(12);
    expect(agg.avg_block_height).toBe(1000);
    expect(agg.max_block_height).toBe(1000);
    expect(agg.avg_sync_percent).toBe(99.5);
    expect(agg.avg_rpc_latency_ms).toBe(250);
  });

  it('returns zeros for an empty fleet', () => {
    const agg = aggregateNetworkHealth([]);
    expect(agg).toEqual({
      total_nodes: 0,
      healthy_nodes: 0,
      degraded_nodes: 0,
      offline_nodes: 0,
      total_peers: 0,
      avg_block_height: 0,
      max_block_height: 0,
      avg_sync_percent: 0,
      avg_rpc_latency_ms: 0,
    });
  });
});

describe('calculateNetworkHealth', () => {
  beforeEach(() => {
    queryMock.mockReset();
  });

  it('queries one row per node (no cross join) and inserts exact aggregates', async () => {
    const rows = [
      node({ health_status: 'healthy', peer_count: 10, block_height: 100 }),
      node({ health_status: 'healthy', peer_count: 10, block_height: 100 }),
      node({ health_status: 'degraded', peer_count: 4, block_height: 98 }),
      node({ health_status: 'offline', peer_count: 0, block_height: 90 }),
    ];
    queryMock
      .mockResolvedValueOnce({ rows, rowCount: rows.length }) // SELECT
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }); // INSERT

    await calculateNetworkHealth();

    expect(queryMock).toHaveBeenCalledTimes(2);

    const selectSql = queryMock.mock.calls[0]![0] as string;
    expect(selectSql.toUpperCase()).not.toContain('CROSS JOIN');

    const [insertSql, params] = queryMock.mock.calls[1]! as [string, unknown[]];
    expect(insertSql).toContain('INSERT INTO skynet.network_health');
    expect(params).toEqual([
      50, // healthScore = 2/4 healthy
      4,  // total_nodes — would have been 16 with the N² bug
      2,  // healthy_nodes — would have been 8
      1,  // degraded_nodes
      1,  // offline_nodes
      24, // total_peers — would have been 96
      97, // avg_block_height = round((100+100+98+90)/4)
      100, // max_block_height
      100, // avg_sync_percent
      100, // avg_rpc_latency_ms
    ]);
  });

  it('inserts nothing when no nodes reported recently', async () => {
    queryMock.mockResolvedValueOnce({ rows: [], rowCount: 0 });
    await calculateNetworkHealth();
    expect(queryMock).toHaveBeenCalledTimes(1);
  });
});
