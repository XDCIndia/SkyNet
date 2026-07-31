/**
 * GET /api/v1/stats/xdpos-panel — #913 phase 2, #921.
 *
 * Both DB reads (masternode_snapshots counts, getCurrentEpoch()) must be
 * skipped entirely for any chainId other than 50 — querying
 * masternode_snapshots for another chain would silently return mainnet's
 * rows mislabeled as that chain's (it has no chain_id column at all).
 *
 * #921: chains 50 and 51 additionally trigger a live
 * XDPoS_getMasternodesByNumber RPC call (via chainSpecificRpcUrl) to derive
 * `liveQuorum`. Every test in this file that touches chain 50/51 must stub
 * `global.fetch` — otherwise it would attempt a real network call to
 * env.XDC_RPC_URL / env.XDC_APOTHEM_RPC_URL's test-mode defaults. The
 * in-memory live-quorum cache (lib/cache.ts) is a module-level singleton, so
 * it is cleared before every test to prevent cross-test cache pollution.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/stats/xdpos-panel/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';
import { memDelPrefix } from '@/lib/cache';

function mnResponse(body: unknown, ok = true, status = 200) {
  return {
    ok,
    status,
    json: async () => body,
  } as Response;
}

describe('GET /api/v1/stats/xdpos-panel', () => {
  beforeEach(() => {
    mockQuery.mockClear();
    mockQuery.mockResolvedValue(undefined);
    memDelPrefix('xdpos-live-quorum:');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rejects a missing/invalid chainId without touching the DB', async () => {
    const req = createMockRequest('GET', '/api/v1/stats/xdpos-panel');
    const res = await GET(req);
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('does not query masternode_snapshots at all for a non-mainnet chain, and liveQuorum is null (no configured RPC)', async () => {
    const req = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=20931');
    const res = await GET(req);
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(mockQuery).not.toHaveBeenCalled();
    expect(json.data.validatorSet.measured).toBe(false);
    expect(json.data.validatorSet.reason).toContain('single-chain collector');
    expect(json.data.measuredEpoch).toBeNull();
    expect(json.data.liveQuorum).toBeNull();
  });

  it('queries masternode_snapshots and returns real counts for chain 50', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        mnResponse({
          result: {
            Number: 105555016,
            Epoch: 117278,
            Masternodes: new Array(108).fill('0x' + 'aa'.repeat(20)),
            Standbynodes: new Array(210).fill('0x' + 'bb'.repeat(20)),
            Penalty: new Array(5).fill('0x' + 'cc'.repeat(20)),
          },
        })
      )
    );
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
    expect(json.data.liveQuorum.measured).toBe(true);
    expect(json.data.liveQuorum.value.masternodeCount).toBe(108);
    expect(json.data.liveQuorum.value.quorum).toBe(73);
  });

  it('reports validator set unmeasured for chain 50 when the collector has no rows yet', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        mnResponse({ result: { Number: 105555016, Epoch: 117278, Masternodes: new Array(108).fill('0x' + 'aa'.repeat(20)) } })
      )
    );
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

  describe('#921 — Apothem (51) live quorum', () => {
    it('measures the real 25-active set and does NOT render the registry\'s 73-of-108', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          mnResponse({
            result: {
              Number: 84906512,
              Epoch: 95051,
              Masternodes: new Array(25).fill('0x' + 'aa'.repeat(20)),
              Standbynodes: new Array(7).fill('0x' + 'bb'.repeat(20)),
              Penalty: new Array(17).fill('0x' + 'cc'.repeat(20)),
            },
          })
        )
      );

      const req = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=51');
      const res = await GET(req);
      const json = await res.json();

      expect(res.status).toBe(200);
      // Chain 51 never touches masternode_snapshots (single-chain collector, mainnet only).
      expect(mockQuery).not.toHaveBeenCalled();
      expect(json.data.liveQuorum.measured).toBe(true);
      expect(json.data.liveQuorum.value.masternodeCount).toBe(25);
      expect(json.data.liveQuorum.value.masternodeCount).not.toBe(108);
      expect(json.data.liveQuorum.value.quorum).toBe(17);
      expect(json.data.liveQuorum.value.quorum).not.toBe(73);
      expect(json.data.liveQuorum.value.standby).toBe(7);
      expect(json.data.liveQuorum.value.penalized).toBe(17);
    });

    it('degrades to unmeasured with a stated reason on RPC failure — never falls back to the registry 73/108', async () => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));

      const req = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=51');
      const res = await GET(req);
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.data.liveQuorum.measured).toBe(false);
      expect(json.data.liveQuorum.reason).toContain('ECONNREFUSED');
      // Never the shape rejected in review ("not available"/"no data"), and
      // never a silent registry fallback (73/108 must not appear anywhere).
      expect(json.data.liveQuorum.reason.toLowerCase()).not.toContain('not available');
      expect(json.data.liveQuorum.reason.toLowerCase()).not.toContain('no data');
      expect(JSON.stringify(json.data.liveQuorum)).not.toContain('73');
      expect(JSON.stringify(json.data.liveQuorum)).not.toContain('108');
    });

    it('degrades to unmeasured on a timeout, naming the timeout as the cause', async () => {
      const abortError = new Error('The operation was aborted');
      abortError.name = 'TimeoutError';
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(abortError));

      const req = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=51');
      const res = await GET(req);
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.data.liveQuorum.measured).toBe(false);
      expect(json.data.liveQuorum.reason).toContain('did not respond');
      expect(json.data.liveQuorum.reason).toMatch(/\d+ms/);
    });

    it('degrades to unmeasured on a malformed (non-JSON-RPC-shaped) response', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(mnResponse({ result: { Number: 84906512 } })));

      const req = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=51');
      const res = await GET(req);
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.data.liveQuorum.measured).toBe(false);
      expect(json.data.liveQuorum.reason).toContain('Masternodes array');
    });

    it('degrades to unmeasured on an HTTP error status', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(mnResponse({}, false, 502)));

      const req = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=51');
      const res = await GET(req);
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.data.liveQuorum.measured).toBe(false);
      expect(json.data.liveQuorum.reason).toContain('502');
    });

    it('caches the live result — a second request within the TTL does not call fetch again', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        mnResponse({
          result: {
            Number: 84906512,
            Epoch: 95051,
            Masternodes: new Array(25).fill('0x' + 'aa'.repeat(20)),
          },
        })
      );
      vi.stubGlobal('fetch', fetchMock);

      const req1 = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=51');
      await GET(req1);
      const req2 = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=51');
      await GET(req2);

      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });
});
