/**
 * Regression tests for GET /api/export/social-card (#826).
 *
 * Before this fix, the response always hardcoded `chainId: '50'` /
 * `network: 'XDC Network'` while the underlying block-height/peer/node
 * query was NOT scoped to any chain at all — it aggregated every chain's
 * node_metrics rows and mislabeled the fleet-wide number as mainnet's. The
 * fix scopes the query to the requested (or default) chain id so the label
 * matches the data.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { GET } from '@/app/api/v1/export/social-card/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

function mockSocialCardQueries({
  health = [{ health_score: 95 }] as object[],
  metrics = [{ avg_block_height: '100', max_block_height: '100', total_peers: '3', active_nodes: '2' }] as object[],
  incidents = [{ count: '0' }] as object[],
} = {}) {
  mockQuery
    .mockResolvedValueOnce({ rows: health })
    .mockResolvedValueOnce({ rows: metrics })
    .mockResolvedValueOnce({ rows: incidents });
}

describe('GET /api/export/social-card', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('defaults to the registry default chain id (50 / XDC Mainnet) when no chainId query param is given', async () => {
    mockSocialCardQueries();
    const req = createMockRequest('GET', 'http://localhost/api/export/social-card');
    const res = await GET(req);
    const body = await res.json();

    expect(body.chainId).toBe('50');
    expect(body.network).toBe('XDC Mainnet');

    // The metrics query must be scoped to chain_id = 50, not unfiltered.
    const metricsCall = mockQuery.mock.calls[1] as [string, unknown[]];
    expect(metricsCall[0]).toMatch(/chain_id\s*=\s*\$1/);
    expect(metricsCall[1]).toEqual([50]);
  });

  it('a novel/unregistered chainId is honoured (never gated) and its data is scoped correctly', async () => {
    mockSocialCardQueries({
      metrics: [{ avg_block_height: '7', max_block_height: '7', total_peers: '1', active_nodes: '1' }],
    });
    const req = createMockRequest('GET', 'http://localhost/api/export/social-card?chainId=999999999');
    const res = await GET(req);
    const body = await res.json();

    expect(body.chainId).toBe('999999999');
    expect(body.network).toBe('Network 999999999'); // fallback label, not a fabricated one
    expect(body.stats.blockHeight).toBe(7);

    const metricsCall = mockQuery.mock.calls[1] as [string, unknown[]];
    expect(metricsCall[1]).toEqual([999999999]);
  });

  it('an invalid chainId query param falls back to the default rather than erroring', async () => {
    mockSocialCardQueries();
    const req = createMockRequest('GET', 'http://localhost/api/export/social-card?chainId=not-a-number');
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.chainId).toBe('50');
  });
});
