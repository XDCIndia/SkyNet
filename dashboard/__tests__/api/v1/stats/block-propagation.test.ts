/**
 * GET /api/v1/stats/block-propagation — #913 phase 4.
 *
 * skynet.block_propagation is live with 5M+ rows and previously had no
 * consumer on /stats at all (see lib/block-propagation-panel.ts's doc
 * comment). This route reads a recent-blocks window and hands the raw rows
 * to the pure summarizePropagation() helper (tested independently in
 * __tests__/lib/block-propagation-panel.test.ts) — these tests cover the
 * route's own concerns: param validation, the recent_blocks SQL shape, and
 * graceful degradation when the table doesn't exist yet.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { GET } from '@/app/api/v1/stats/block-propagation/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

describe('GET /api/v1/stats/block-propagation', () => {
  beforeEach(() => {
    mockQuery.mockClear();
    mockQuery.mockResolvedValue(undefined);
  });

  it('rejects a missing/invalid chainId without touching the DB', async () => {
    const req = createMockRequest('GET', '/api/v1/stats/block-propagation');
    const res = await GET(req);
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects chainId=0 and negative chainId', async () => {
    for (const bad of ['0', '-5', 'abc']) {
      const req = createMockRequest('GET', `/api/v1/stats/block-propagation?chainId=${bad}`);
      const res = await GET(req);
      expect(res.status).toBe(400);
    }
  });

  it('queries skynet.block_propagation with the requested chainId and default window', async () => {
    mockQuery.mockResolvedValueOnce([
      { block_number: 100, node_id: 'n1', propagation_ms: 90 },
      { block_number: 100, node_id: 'n2', propagation_ms: 250 },
    ]);
    const req = createMockRequest('GET', '/api/v1/stats/block-propagation?chainId=20931');
    const res = await GET(req);
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain('FROM skynet.block_propagation');
    expect(params).toEqual([20931, 200]);
    expect(json.success).toBe(true);
    expect(json.data.chainId).toBe(20931);
    expect(json.data.summary.reportingNodes).toBe(2);
    expect(json.data.summary.spread.measured).toBe(true);
  });

  it('returns spread unmeasured for a single-reporter chain (mainnet/Apothem shape)', async () => {
    mockQuery.mockResolvedValueOnce(
      Array.from({ length: 10 }, (_, i) => ({ block_number: 1000 + i, node_id: 'only-node', propagation_ms: 90 + i }))
    );
    const req = createMockRequest('GET', '/api/v1/stats/block-propagation?chainId=50');
    const res = await GET(req);
    const json = await res.json();

    expect(json.data.summary.reportingNodes).toBe(1);
    expect(json.data.summary.spread.measured).toBe(false);
    expect(json.data.summary.spread.reason).toMatch(/only 1 node reported/i);
  });

  it('clamps windowBlocks to the max and falls back to the default on invalid input', async () => {
    mockQuery.mockResolvedValue([]);

    const tooLarge = createMockRequest('GET', '/api/v1/stats/block-propagation?chainId=50&windowBlocks=100000');
    await GET(tooLarge);
    expect(mockQuery.mock.calls[0][1]).toEqual([50, 500]);

    mockQuery.mockClear();
    mockQuery.mockResolvedValue([]);
    const invalid = createMockRequest('GET', '/api/v1/stats/block-propagation?chainId=50&windowBlocks=notanumber');
    await GET(invalid);
    expect(mockQuery.mock.calls[0][1]).toEqual([50, 200]);
  });

  it('returns a null summary (not an error) for a chain with zero rows in the window', async () => {
    mockQuery.mockResolvedValueOnce([]);
    const req = createMockRequest('GET', '/api/v1/stats/block-propagation?chainId=999999');
    const res = await GET(req);
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.data.summary).toBeNull();
    expect(json.data.tableReady).toBe(true);
  });

  it('degrades gracefully (tableReady:false, no 500) when migration 136 has not been applied', async () => {
    mockQuery.mockRejectedValueOnce(new Error('relation "skynet.block_propagation" does not exist'));
    const req = createMockRequest('GET', '/api/v1/stats/block-propagation?chainId=50');
    const res = await GET(req);
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.data.tableReady).toBe(false);
    expect(json.data.summary).toBeNull();
  });

  it('returns 500 on an unrelated DB error', async () => {
    mockQuery.mockRejectedValueOnce(new Error('connection terminated'));
    const req = createMockRequest('GET', '/api/v1/stats/block-propagation?chainId=50');
    const res = await GET(req);
    expect(res.status).toBe(500);
  });
});
