import { describe, it, expect } from 'vitest';
import { aggregateMethodStats, aggregateMethodTotals } from '@/lib/rpc-analytics';
import type { ProbeRow } from '@/lib/rpc-probes';

const row = (over: Partial<ProbeRow>): ProbeRow => ({
  endpoint_url: 'https://rpc.xdc.org',
  region: 'local',
  method: 'eth_blockNumber',
  ts: new Date('2026-07-26T00:00:00Z'),
  latency_ms: 100,
  ok: true,
  error: null,
  block_number: 1000,
  ...over,
});

describe('aggregateMethodStats', () => {
  it('computes volume, latency percentiles and error counts per method+endpoint', () => {
    const rows: ProbeRow[] = [
      row({ ts: new Date('2026-07-26T00:00:00Z'), latency_ms: 100 }),
      row({ ts: new Date('2026-07-26T00:01:00Z'), latency_ms: 200 }),
      row({ ts: new Date('2026-07-26T00:02:00Z'), latency_ms: 300 }),
      row({
        ts: new Date('2026-07-26T00:03:00Z'),
        ok: false,
        latency_ms: null,
        error: 'HTTP 429',
        block_number: null,
      }),
      row({
        ts: new Date('2026-07-26T00:04:00Z'),
        ok: false,
        latency_ms: null,
        error: 'timeout',
        block_number: null,
      }),
    ];

    const [stats] = aggregateMethodStats(rows);
    expect(stats).toBeDefined();
    if (!stats) return;

    expect(stats.method).toBe('eth_blockNumber');
    expect(stats.endpointUrl).toBe('https://rpc.xdc.org');
    expect(stats.total).toBe(5);
    expect(stats.okCount).toBe(3);
    expect(stats.errorCount).toBe(2);
    expect(stats.errorRatePct).toBe(40);
    expect(stats.avgLatencyMs).toBe(200);
    expect(stats.p50LatencyMs).toBe(200);
    expect(stats.p95LatencyMs).toBe(300);
    expect(stats.p99LatencyMs).toBe(300);
    expect(stats.errorsByClass.rate_limit).toBe(1);
    expect(stats.errorsByClass.timeout).toBe(1);
    expect(stats.errorsByClass.revert).toBe(0);
    // most recent row is the timeout
    expect(stats.lastError).toBe('timeout');
    expect(stats.lastErrorClass).toBe('timeout');
    expect(stats.lastRequestAt).toBe('2026-07-26T00:04:00.000Z');
  });

  it('keeps methods and endpoints in separate groups', () => {
    const rows: ProbeRow[] = [
      row({ method: 'eth_blockNumber', latency_ms: 100 }),
      row({ method: 'eth_chainId', latency_ms: 50, block_number: null }),
      row({ method: 'eth_blockNumber', endpoint_url: 'https://erpc.xdcrpc.com', latency_ms: 400 }),
    ];

    const stats = aggregateMethodStats(rows);

    expect(stats).toHaveLength(3);
    const blockNumber = stats.find(
      (s) => s.method === 'eth_blockNumber' && s.endpointUrl === 'https://rpc.xdc.org'
    )!;
    expect(blockNumber.p50LatencyMs).toBe(100);
    expect(stats.find((s) => s.method === 'eth_chainId')!.p50LatencyMs).toBe(50);
    expect(
      stats.find((s) => s.endpointUrl === 'https://erpc.xdcrpc.com')!.p50LatencyMs
    ).toBe(400);
  });

  it('sorts by method, then endpoint, then region', () => {
    const rows: ProbeRow[] = [
      row({ method: 'net_version', endpoint_url: 'https://b.example.com' }),
      row({ method: 'eth_chainId', endpoint_url: 'https://b.example.com' }),
      row({ method: 'eth_chainId', endpoint_url: 'https://a.example.com' }),
    ];

    const stats = aggregateMethodStats(rows);

    expect(stats.map((s) => `${s.method}|${s.endpointUrl}`)).toEqual([
      'eth_chainId|https://a.example.com',
      'eth_chainId|https://b.example.com',
      'net_version|https://b.example.com',
    ]);
  });

  it('reports null latency stats when every request failed', () => {
    const rows: ProbeRow[] = [
      row({ ok: false, latency_ms: null, error: 'HTTP 502', block_number: null }),
    ];

    const [stats] = aggregateMethodStats(rows);

    expect(stats!.avgLatencyMs).toBeNull();
    expect(stats!.p50LatencyMs).toBeNull();
    expect(stats!.errorCount).toBe(1);
    expect(stats!.errorsByClass.node_internal).toBe(1);
    expect(stats!.lastErrorClass).toBe('node_internal');
  });

  it('returns empty for no rows', () => {
    expect(aggregateMethodStats([])).toEqual([]);
  });
});

describe('aggregateMethodTotals', () => {
  it('rolls up per method across endpoints', () => {
    const rows: ProbeRow[] = [
      row({ method: 'eth_blockNumber', endpoint_url: 'https://a.example.com', latency_ms: 100 }),
      row({ method: 'eth_blockNumber', endpoint_url: 'https://b.example.com', latency_ms: 300 }),
      row({
        method: 'eth_blockNumber',
        endpoint_url: 'https://b.example.com',
        ok: false,
        latency_ms: null,
        error: 'execution reverted',
        block_number: null,
      }),
      row({ method: 'eth_chainId', endpoint_url: 'https://a.example.com', latency_ms: 50 }),
    ];

    const totals = aggregateMethodTotals(rows);

    expect(totals).toHaveLength(2);

    const blockNumber = totals.find((t) => t.method === 'eth_blockNumber')!;
    expect(blockNumber.endpointCount).toBe(2);
    expect(blockNumber.total).toBe(3);
    expect(blockNumber.okCount).toBe(2);
    expect(blockNumber.errorCount).toBe(1);
    expect(blockNumber.errorRatePct).toBeCloseTo(33.33);
    expect(blockNumber.p50LatencyMs).toBe(100); // nearest-rank over [100, 300]
    expect(blockNumber.errorsByClass.revert).toBe(1);

    const chainId = totals.find((t) => t.method === 'eth_chainId')!;
    expect(chainId.endpointCount).toBe(1);
    expect(chainId.errorRatePct).toBe(0);
  });

  it('returns empty for no rows', () => {
    expect(aggregateMethodTotals([])).toEqual([]);
  });
});
