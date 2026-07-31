/**
 * GET /api/v1/stats/xdpos-panel — #913 phase 2, #921, #935.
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
 * env.XDC_RPC_URL / env.XDC_APOTHEM_RPC_URL's test-mode defaults.
 *
 * #935: every OTHER chain (no configured RPC) now also queries
 * skynet.stats_blocks for its observed-producer set — two calls through the
 * shared `mockQuery` mock (max(number), then the GROUP BY miner). Tests that
 * only care about the validator-set/liveQuorum behaviour stub these with
 * `mockQuery.mockResolvedValue(undefined)` from beforeEach (an empty/absent
 * observed set), which is a legitimate response (chain never recorded a
 * block), not a special case.
 *
 * The in-memory caches (lib/cache.ts) are module-level singletons, so both
 * the live-quorum and observed-producers cache prefixes are cleared before
 * every test to prevent cross-test cache pollution.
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
    memDelPrefix('xdpos-observed-producers:');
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
    // #935: chain 20931 has no configured RPC, so it now queries
    // skynet.stats_blocks for its observed-producer set — max(number) first.
    // beforeEach's default `mockResolvedValue(undefined)` already makes that
    // probe resolve `undefined` (no rows), which short-circuits before the
    // GROUP BY query ever runs — a legitimate "nothing recorded yet"
    // response, not a special case.
    const req = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=20931');
    const res = await GET(req);
    const json = await res.json();

    expect(res.status).toBe(200);
    const sqlCalls = mockQuery.mock.calls.map(([sql]) => sql as string);
    expect(sqlCalls.every((sql) => !sql.includes('masternode_snapshots'))).toBe(true);
    expect(json.data.validatorSet.measured).toBe(false);
    expect(json.data.validatorSet.reason).toContain('single-chain collector');
    expect(json.data.measuredEpoch).toBeNull();
    expect(json.data.liveQuorum).toBeNull();
    expect(json.data.observedProducers.measured).toBe(false);
    // Only the max(number) probe ran — no GROUP BY over stats_blocks once
    // that probe came back empty.
    expect(mockQuery).toHaveBeenCalledTimes(1);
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

  describe('#935 — observed-producer quorum for chains without a configured RPC', () => {
    it('derives chain 747\'s real 4-producer set (quorum 3 of 4), excluding the zero address at the SQL level', async () => {
      mockQuery
        .mockResolvedValueOnce({ max: 13491 }) // max(number)
        .mockResolvedValueOnce([
          { miner: '0x951312719a8a501336ddd0fd2fdf4cd199733157', blocks: 3665 },
          { miner: '0xcdf377d06cd26a6db8d2e00ae46662e6421e148c', blocks: 3604 },
          { miner: '0x70f2c2aa31d12eda0cfe8015eeecffbb0deb87b2', blocks: 3600 },
          { miner: '0x476ad27b00ab81391abf28d1df1e874880790763', blocks: 3599 },
        ]);

      const req = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=747');
      const res = await GET(req);
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.data.liveQuorum).toBeNull();
      expect(json.data.observedProducers.measured).toBe(true);
      expect(json.data.observedProducers.value.producers).toHaveLength(4);
      expect(json.data.observedProducers.value.quorum).toBe(3);
      expect(json.data.observedProducers.value.quorum).not.toBe(73);

      // The zero-address exclusion is a bound SQL parameter, never a
      // string-interpolated literal — and never left to client-side
      // filtering alone.
      const [groupBySql, groupByParams] = mockQuery.mock.calls[1]!;
      expect(groupBySql).toContain('miner <> $3');
      expect(groupByParams).toContain('0x0000000000000000000000000000000000000000');
      expect(groupBySql).toContain('GROUP BY miner');
    });

    it('bounds the query to a fixed block window off the chain\'s own max(number), never scanning full history', async () => {
      mockQuery.mockResolvedValueOnce({ max: 227738 }).mockResolvedValueOnce([]);

      const req = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=34093');
      await GET(req);

      const [maxSql] = mockQuery.mock.calls[0]!;
      expect(maxSql).toContain('max(number)');
      expect(maxSql).toContain('FROM skynet.stats_blocks');

      const [groupBySql, groupByParams] = mockQuery.mock.calls[1]!;
      expect(groupBySql).toContain('number > $2');
      // windowStart = 227738 - 5000 = 222738.
      expect(groupByParams).toEqual([34093, 222738, '0x0000000000000000000000000000000000000000']);
    });

    it('falls back to unmeasured when the chain has recorded no blocks at all (never a fabricated 0-producer set)', async () => {
      mockQuery.mockResolvedValueOnce(undefined);

      const req = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=999999');
      const res = await GET(req);
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.data.observedProducers.measured).toBe(false);
      expect(json.data.observedProducers.reason).toContain('999999');
      expect(json.data.observedProducers.reason.toLowerCase()).not.toContain('not available');
      expect(json.data.observedProducers.reason.toLowerCase()).not.toContain('no data');
      // Only the max(number) probe ran — no GROUP BY over stats_blocks for a
      // chain with nothing recorded.
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });

    it('falls back to unmeasured when the only rows in the window are the zero address', async () => {
      mockQuery
        .mockResolvedValueOnce({ max: 500 })
        .mockResolvedValueOnce([{ miner: '0x0000000000000000000000000000000000000000', blocks: 500 }]);

      const req = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=5555');
      const res = await GET(req);
      const json = await res.json();

      expect(json.data.observedProducers.measured).toBe(false);
    });

    it('is null for chain 50 (live RPC answers first — tier 2 never runs)', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          mnResponse({ result: { Number: 105555016, Masternodes: new Array(108).fill('0x' + 'aa'.repeat(20)) } })
        )
      );
      mockQuery.mockResolvedValueOnce({ active: 108, standby: 209, penalized: 6, epoch: 117277, as_of: null });

      const req = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=50');
      const res = await GET(req);
      const json = await res.json();

      expect(json.data.observedProducers).toBeNull();
      // Only the masternode_snapshots row + getCurrentEpoch's query ran — no
      // stats_blocks probe for a chain that already has a live-RPC answer.
      expect(mockQuery).toHaveBeenCalledTimes(2);
    });

    it('is null for chain 51 (live RPC answers first — tier 2 never runs)', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(mnResponse({ result: { Number: 84906512, Masternodes: new Array(25).fill('0x' + 'aa'.repeat(20)) } }))
      );

      const req = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=51');
      const res = await GET(req);
      const json = await res.json();

      expect(json.data.observedProducers).toBeNull();
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('caches the observed-producer result — a second request within the TTL does not re-query the DB', async () => {
      mockQuery
        .mockResolvedValueOnce({ max: 13491 })
        .mockResolvedValueOnce([{ miner: '0x951312719a8a501336ddd0fd2fdf4cd199733157', blocks: 3665 }]);

      const req1 = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=747');
      await GET(req1);
      const callsAfterFirst = mockQuery.mock.calls.length;

      const req2 = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=747');
      await GET(req2);

      expect(mockQuery.mock.calls.length).toBe(callsAfterFirst);
    });
  });
});
