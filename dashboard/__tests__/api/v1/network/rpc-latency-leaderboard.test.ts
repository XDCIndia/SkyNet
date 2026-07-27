import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/network/rpc-latency-leaderboard/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

const probeRow = {
  endpoint_url: 'https://rpc.xdc.org',
  region: 'local',
  method: 'eth_blockNumber',
  ts: new Date('2026-07-26T00:00:00Z'),
  latency_ms: 120,
  ok: true,
  error: null,
  block_number: 9000000,
};

describe('GET /api/v1/network/rpc-latency-leaderboard (#704)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('is public (no auth) and ranks endpoints fastest-first', async () => {
    mockQuery.mockResolvedValueOnce([
      { ...probeRow, latency_ms: 300 },
      { ...probeRow, endpoint_url: 'https://erpc.xdcrpc.com', latency_ms: 90 },
      { ...probeRow, endpoint_url: 'https://erpc.xdcrpc.com', latency_ms: 110 },
    ]);

    const res = await GET(createMockRequest('GET', '/api/v1/network/rpc-latency-leaderboard'));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.window).toBe('24h');
    expect(data.data.storageReady).toBe(true);

    const board = data.data.leaderboard;
    expect(board).toHaveLength(2);
    expect(board[0].endpointUrl).toBe('https://erpc.xdcrpc.com');
    expect(board[0].rank).toBe(1);
    expect(board[0].p50LatencyMs).toBe(90);
    expect(board[1].endpointUrl).toBe('https://rpc.xdc.org');
    expect(board[1].rank).toBe(2);
  });

  it('rejects an invalid window', async () => {
    const res = await GET(
      createMockRequest('GET', '/api/v1/network/rpc-latency-leaderboard?window=5m')
    );
    expect(res.status).toBe(400);
  });

  it('degrades gracefully when the probe table does not exist yet', async () => {
    mockQuery.mockRejectedValueOnce(
      new Error('relation "skynet.rpc_probe_results" does not exist')
    );

    const res = await GET(createMockRequest('GET', '/api/v1/network/rpc-latency-leaderboard'));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.storageReady).toBe(false);
    expect(data.data.leaderboard).toEqual([]);
  });
});
