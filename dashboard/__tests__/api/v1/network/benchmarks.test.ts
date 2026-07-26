/**
 * Route tests for GET /api/v1/network/benchmarks (#647).
 *
 * DB is mocked via lib/test-utils (mockQuery); the 15s in-memory cache is
 * cleared between tests.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/network/benchmarks/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';
import { memDelPrefix } from '@/lib/cache';

interface MockBlockRow {
  number: number;
  ts: number;
  tx_count: number;
  gas_used: number;
  gas_limit: number;
}

function mockDb(blocks: MockBlockRow[], best: number | null, committed: number | null) {
  mockQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('stats_blocks')) {
      return { rows: blocks };
    }
    if (sql.includes('skynet.nodes')) {
      return { rows: [{ best, committed }] };
    }
    return { rows: [] };
  });
}

/** 21 blocks, 2s apart, newest first (as the SQL ORDER BY number DESC yields). */
function sampleBlocks(): MockBlockRow[] {
  const rows: MockBlockRow[] = [];
  for (let i = 20; i >= 0; i--) {
    rows.push({
      number: 100 + i,
      ts: i * 2,
      tx_count: i % 3 === 0 ? 10 : 0,
      gas_used: (i % 3 === 0 ? 10 : 0) * 21_000,
      gas_limit: 42_000_000,
    });
  }
  return rows;
}

describe('GET /api/v1/network/benchmarks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    memDelPrefix('network:benchmarks:');
  });

  it('returns the full benchmark set for mainnet', async () => {
    mockDb(sampleBlocks(), 120, 117);

    const res = await GET(createMockRequest('GET', '/api/v1/network/benchmarks'));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    const data = json.data;
    expect(data.network).toBe('mainnet');
    expect(data.chainId).toBe(50);
    expect(data.sampleSize).toBe(21);
    expect(data.blockTimeMeanSec).toBe(2);
    expect(data.blockTimeP95Sec).toBe(2);
    expect(data.realtimeTps).toBe(1.5);
    expect(data.maxObservedTps).toBe(5);
    expect(data.theoreticalTps).toBe(1000);
    expect(data.finalityLagBlocks).toBe(3);
    expect(data.timeToFinalitySec).toBe(6);
    expect(data.modelVersion).toBeDefined();
    expect(data.computedAt).toBeDefined();
    expect(res.headers.get('Cache-Control')).toContain('s-maxage=15');
  });

  it('returns null metrics when no blocks have been ingested yet', async () => {
    mockDb([], null, null);

    const res = await GET(createMockRequest('GET', '/api/v1/network/benchmarks'));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.data.sampleSize).toBe(0);
    expect(json.data.realtimeTps).toBeNull();
    expect(json.data.blockTimeMeanSec).toBeNull();
    expect(json.data.timeToFinalitySec).toBeNull();
  });

  it('maps chainId=51 to the apothem network and scopes queries to chain 51', async () => {
    mockDb(sampleBlocks(), 200, 197);

    const res = await GET(createMockRequest('GET', '/api/v1/network/benchmarks?chainId=51'));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.data.network).toBe('apothem');
    expect(json.data.chainId).toBe(51);
    const blocksCall = mockQuery.mock.calls.find(([sql]) => String(sql).includes('stats_blocks'));
    expect(blocksCall?.[1]?.[0]).toBe(51);
    const nodesCall = mockQuery.mock.calls.find(([sql]) => String(sql).includes('skynet.nodes'));
    expect(nodesCall?.[1]).toEqual([51]);
  });

  it('returns 500 when the database is unavailable', async () => {
    mockQuery.mockRejectedValue(new Error('connection refused'));

    const res = await GET(createMockRequest('GET', '/api/v1/network/benchmarks'));
    const json = await res.json();

    expect(res.status).toBe(500);
    expect(json.error).toBeDefined();
  });

  it('serves the second identical request from the 15s cache', async () => {
    mockDb(sampleBlocks(), 120, 117);

    await GET(createMockRequest('GET', '/api/v1/network/benchmarks'));
    const callsAfterFirst = mockQuery.mock.calls.length;
    const res = await GET(createMockRequest('GET', '/api/v1/network/benchmarks'));

    expect(res.status).toBe(200);
    expect(mockQuery.mock.calls.length).toBe(callsAfterFirst);
  });
});
