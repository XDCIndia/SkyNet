/**
 * GET /api/v1/stats/xdpos-panel — #913 phase 2.
 *
 * Both DB reads (masternode_snapshots counts, getCurrentEpoch()) must be
 * skipped entirely for any chainId other than 50 — querying
 * masternode_snapshots for another chain would silently return mainnet's
 * rows mislabeled as that chain's (it has no chain_id column at all).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { GET } from '@/app/api/v1/stats/xdpos-panel/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

describe('GET /api/v1/stats/xdpos-panel', () => {
  beforeEach(() => {
    mockQuery.mockClear();
    mockQuery.mockResolvedValue(undefined);
  });

  it('rejects a missing/invalid chainId without touching the DB', async () => {
    const req = createMockRequest('GET', '/api/v1/stats/xdpos-panel');
    const res = await GET(req);
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('does not query masternode_snapshots at all for a non-mainnet chain', async () => {
    const req = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=20931');
    const res = await GET(req);
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(mockQuery).not.toHaveBeenCalled();
    expect(json.data.validatorSet.measured).toBe(false);
    expect(json.data.validatorSet.reason).toContain('single-chain collector');
    expect(json.data.measuredEpoch).toBeNull();
  });

  it('queries masternode_snapshots and returns real counts for chain 50', async () => {
    mockQuery
      .mockResolvedValueOnce({ active: 108, standby: 209, penalized: 6, epoch: 117277, as_of: '2026-07-31T02:23:26Z' })
      .mockResolvedValueOnce({ epoch: 117277, round: 25477541, block_number: 105549903 });

    const req = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=50');
    const res = await GET(req);
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(mockQuery).toHaveBeenCalledTimes(2);
    const [sql] = mockQuery.mock.calls[0];
    expect(sql).toContain('FROM skynet.masternode_snapshots');
    expect(json.data.validatorSet.measured).toBe(true);
    expect(json.data.validatorSet.value).toMatchObject({ active: 108, standby: 209, penalized: 6, epoch: 117277 });
    expect(json.data.measuredEpoch).toBe(117277);
  });

  it('reports validator set unmeasured for chain 50 when the collector has no rows yet', async () => {
    // A bare aggregate query (no GROUP BY) always returns exactly one row
    // even over an empty table — epoch is null via the `latest` CTE, not a
    // missing row. getCurrentEpoch()'s own query (ORDER BY … LIMIT 1) is the
    // one that legitimately returns zero rows (-> undefined) when empty.
    mockQuery
      .mockResolvedValueOnce({ active: 0, standby: 0, penalized: 0, epoch: null, as_of: null })
      .mockResolvedValueOnce(undefined);

    const req = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=50');
    const res = await GET(req);
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.data.validatorSet.measured).toBe(false);
    expect(json.data.measuredEpoch).toBeNull();
  });
});
