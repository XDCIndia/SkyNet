/**
 * Route tests for GET /api/v1/gas/oracle (#494).
 *
 * DB is mocked via lib/test-utils (mockQuery); the RPC leg is mocked by
 * stubbing global fetch. The 30s in-memory cache is cleared between tests.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/gas/oracle/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';
import { memDelPrefix } from '@/lib/cache';

const TWO_GWEI_HEX = '0x77359400'; // 2_000_000_000 wei

function mockRpcGasPrice(hex: string | null) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      if (hex === null) throw new Error('RPC 502');
      return { ok: true, json: async () => ({ jsonrpc: '2.0', id: 1, result: hex }) } as Response;
    })
  );
}

function mockDb(samplesGwei: number[], blocks: { gas_used: number; gas_limit: number }[]) {
  mockQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('node_metrics')) {
      return { rows: samplesGwei.map((gwei) => ({ gwei })) };
    }
    if (sql.includes('stats_blocks')) {
      return { rows: blocks };
    }
    return { rows: [] };
  });
}

describe('GET /api/v1/gas/oracle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    memDelPrefix('gas:oracle:');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns tiered estimates with 90% CIs from node_metrics samples + RPC', async () => {
    mockDb([0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55], [
      { gas_used: 1_000_000, gas_limit: 10_000_000 },
      { gas_used: 3_000_000, gas_limit: 10_000_000 },
    ]);
    mockRpcGasPrice(TWO_GWEI_HEX);

    const res = await GET(createMockRequest('GET', '/api/v1/gas/oracle'));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.network).toBe('mainnet');
    expect(data.chainId).toBe(50);
    expect(data.unit).toBe('Gwei');
    for (const tier of ['slow', 'standard', 'fast'] as const) {
      expect(typeof data[tier].price).toBe('number');
      expect(data[tier].ci90.low).toBeLessThanOrEqual(data[tier].price);
      expect(data[tier].ci90.high).toBeGreaterThanOrEqual(data[tier].price);
    }
    expect(data.slow.price).toBeLessThan(data.standard.price);
    expect(data.standard.price).toBeLessThan(data.fast.price);
    expect(data.rpcGasPrice).toBe(2);
    expect(data.sampleSize).toBe(9); // 8 DB samples + 1 RPC sample
    expect(data.utilization).toBeCloseTo(0.2);
    expect(data.fallback).toBeUndefined();
    expect(data.modelVersion).toBeDefined();
    expect(res.headers.get('Cache-Control')).toContain('s-maxage=30');
  });

  it('degrades gracefully when the RPC endpoint fails', async () => {
    mockDb([0.3, 0.4, 0.5], []);
    mockRpcGasPrice(null);

    const res = await GET(createMockRequest('GET', '/api/v1/gas/oracle'));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.rpcGasPrice).toBeNull();
    expect(data.utilization).toBeNull();
    expect(data.sampleSize).toBe(3);
    expect(data.standard.price).toBeGreaterThan(0);
  });

  it('returns fallback defaults (200, fallback flag) when DB and RPC both fail', async () => {
    mockQuery.mockRejectedValue(new Error('connection refused'));
    mockRpcGasPrice(null);

    const res = await GET(createMockRequest('GET', '/api/v1/gas/oracle'));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.fallback).toBe(true);
    expect(data.degraded).toBe(true);
    expect(data.sampleSize).toBe(0);
    expect(data.standard.price).toBe(0.5);
  });

  it('drops hostile sample values (negative, zero, non-numeric)', async () => {
    mockDb([-1, 0, 0.5], []);
    mockRpcGasPrice(null);

    const res = await GET(createMockRequest('GET', '/api/v1/gas/oracle'));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.sampleSize).toBe(1);
    expect(data.standard.price).toBe(0.5);
  });

  it('maps chainId=51 to the apothem network', async () => {
    mockDb([0.5], []);
    mockRpcGasPrice(null);

    const res = await GET(createMockRequest('GET', '/api/v1/gas/oracle?chainId=51'));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.network).toBe('apothem');
    expect(data.chainId).toBe(51);
    // stats_blocks query must be scoped to chain 51
    const blocksCall = mockQuery.mock.calls.find(([sql]) => String(sql).includes('stats_blocks'));
    expect(blocksCall?.[1]).toEqual([51]);
  });

  it('serves the second identical request from the 30s cache', async () => {
    mockDb([0.5, 0.6], []);
    mockRpcGasPrice(TWO_GWEI_HEX);

    await GET(createMockRequest('GET', '/api/v1/gas/oracle'));
    const callsAfterFirst = mockQuery.mock.calls.length;
    const res = await GET(createMockRequest('GET', '/api/v1/gas/oracle'));

    expect(res.status).toBe(200);
    expect(mockQuery.mock.calls.length).toBe(callsAfterFirst);
  });
});
