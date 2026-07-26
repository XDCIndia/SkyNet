import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/network/propagation/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

describe('GET /api/v1/network/propagation (#750)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns a nodes × recent-blocks matrix with per-node and network summaries', async () => {
    mockQuery.mockResolvedValueOnce([
      { node_id: 'n1', name: 'alpha', block_number: '100', propagation_ms: 200 },
      { node_id: 'n1', name: 'alpha', block_number: '99', propagation_ms: 400 },
      { node_id: 'n2', name: 'beta', block_number: '100', propagation_ms: 1200 },
      { node_id: 'n3', name: 'gamma', block_number: '99', propagation_ms: 800 },
    ]);

    const req = createMockRequest('GET', '/api/v1/network/propagation');
    const res = await GET(req);
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.data.storageReady).toBe(true);
    expect(json.data.chainId).toBe(50);
    expect(json.data.blocks).toEqual([100, 99]);

    // Cells align to the blocks array, newest first; missing samples are null.
    const alpha = json.data.nodes.find((n: any) => n.name === 'alpha');
    expect(alpha.cells).toEqual([200, 400]);
    expect(alpha.avgMs).toBe(300);
    expect(alpha.coverage).toBe(2);

    const beta = json.data.nodes.find((n: any) => n.name === 'beta');
    expect(beta.cells).toEqual([1200, null]);
    expect(beta.coverage).toBe(1);

    // Slowest average first.
    expect(json.data.nodes[0].name).toBe('beta');
    expect(json.data.summary.nodeCount).toBe(3);
    expect(json.data.summary.blockCount).toBe(2);
    expect(json.data.summary.avgMs).toBe(650);
  });

  it('degrades gracefully when migration 136 is not applied', async () => {
    mockQuery.mockRejectedValueOnce(new Error('relation "skynet.block_propagation" does not exist'));

    const req = createMockRequest('GET', '/api/v1/network/propagation');
    const res = await GET(req);
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.data.storageReady).toBe(false);
    expect(json.data.nodes).toEqual([]);
    expect(json.data.blocks).toEqual([]);
  });

  it('rejects out-of-range params', async () => {
    const req = createMockRequest('GET', '/api/v1/network/propagation?blocks=5000');
    const res = await GET(req);
    expect(res.status).toBe(400);
  });

  it('passes chainId and block limit to the query', async () => {
    mockQuery.mockResolvedValueOnce([]);

    const req = createMockRequest('GET', '/api/v1/network/propagation?chainId=51&blocks=10');
    const res = await GET(req);
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.data.chainId).toBe(51);
    const [, params] = mockQuery.mock.calls[0];
    expect(params).toEqual([51, 10]);
  });
});
