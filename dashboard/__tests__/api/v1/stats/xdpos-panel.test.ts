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
 * #935/#942 part 2: every OTHER chain (no configured RPC) now also queries
 * skynet.stats_blocks for its observed-producer set AND its observed
 * rotation — two calls through the shared `mockQuery` mock (max(number),
 * then ONE ordered `SELECT number, miner ... ORDER BY number DESC`; both
 * fields are derived from the same rows in JS, not two separate queries —
 * see lib/observed-chain-activity.ts). Tests that only care about the
 * validator-set/liveQuorum behaviour stub these with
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
    // #942: producers + rotation now share ONE cache entry (lib/observed-
    // chain-activity.ts), keyed 'xdpos-observed-activity:' — the old
    // 'xdpos-observed-producers:' prefix no longer exists.
    memDelPrefix('xdpos-observed-activity:');
    // #941 — the three new tier-1-only fetches (missed rounds / measured
    // network config / v2 block) each get their own cache prefix, plus the
    // separate cross-request "previous sample" bookkeeping the timeout-rate
    // derivation reads/writes. All cleared here so no test observes another
    // test's cached RPC result or stale sample.
    memDelPrefix('xdpos-missed-rounds:');
    memDelPrefix('xdpos-network-info:');
    memDelPrefix('xdpos-v2block:');
    memDelPrefix('xdpos-v2block-prev-sample:');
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
      // #941: the route now fires FOUR concurrent XDPoS RPC calls per chain
      // with a configured endpoint (getMasternodesByNumber for liveQuorum,
      // plus getMissedRoundsInEpochByBlockNum / networkInformation /
      // getV2BlockByNumber), each independently cached — so the first
      // request legitimately makes more than one `fetch` call now. What
      // matters for THIS test (caching) is that a second request within
      // every field's TTL adds ZERO further calls, not the literal count
      // from the first request.
      const callsAfterFirst = fetchMock.mock.calls.length;
      expect(callsAfterFirst).toBeGreaterThan(0);

      const req2 = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=51');
      await GET(req2);

      expect(fetchMock.mock.calls.length).toBe(callsAfterFirst);
    });
  });

  describe('#941 — missed rounds, measured epoch/period, round + commit status, timeout rate', () => {
    it('is unmeasured for ALL FOUR new fields on a chain with no configured RPC — never a fabricated 0', async () => {
      // Chain 747 has no rpcEnvKey — none of the four new fetchers should
      // even call global.fetch (callXdposRpc short-circuits on the null
      // chainSpecificRpcUrl before any network I/O).
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      mockQuery.mockResolvedValueOnce({ max: 13491 }).mockResolvedValueOnce([]);

      const req = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=747');
      const res = await GET(req);
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(fetchMock).not.toHaveBeenCalled();

      for (const field of ['missedRounds', 'networkConsensusConfig', 'v2Block', 'timeoutRate'] as const) {
        expect(json.data[field]).not.toBeNull();
        expect(json.data[field].measured).toBe(false);
        expect(json.data[field].reason.toLowerCase()).not.toContain('not available');
        expect(json.data[field].reason.toLowerCase()).not.toContain('no data');
        // The literal "0" must never appear as a stand-in value for absence.
        expect(json.data[field].value).toBeNull();
      }
      expect(json.data.missedRounds.reason).toContain('no dedicated RPC endpoint');
      expect(json.data.networkConsensusConfig.reason).toContain('no dedicated RPC endpoint');
      expect(json.data.v2Block.reason).toContain('no dedicated RPC endpoint');
    });

    it('measures mainnet\'s real missed-round epoch, network config, and v2 block together (chain 50)', async () => {
      const fetchMock = vi.fn(async (_url: string, init: any) => {
        const body = JSON.parse(init.body);
        if (body.method === 'XDPoS_getMasternodesByNumber') {
          return mnResponse({ result: { Number: 105555016, Masternodes: new Array(108).fill('0x' + 'aa'.repeat(20)) } });
        }
        if (body.method === 'XDPoS_getMissedRoundsInEpochByBlockNum') {
          return mnResponse({
            result: {
              EpochRound: 25501500,
              EpochBlockNumber: 105573739,
              MissedRounds: [
                { Round: 25501499, Miner: '0x24c0832d9df8189166d8e4e2cedc40ad69077b17' },
                { Round: 25501498, Miner: '0xa451235cb2284dda8942a16aead3eb494b46d508' },
              ],
            },
          });
        }
        if (body.method === 'XDPoS_networkInformation') {
          return mnResponse({ result: { NetworkId: 50, ConsensusConfigs: { period: 2, epoch: 900 } } });
        }
        if (body.method === 'XDPoS_getV2BlockByNumber') {
          return mnResponse({
            result: {
              Number: 105574202,
              Round: 25501965,
              Committed: false,
              Miner: '0xE4710A854B24062FF37AB6636BD9A456E24C1635',
            },
          });
        }
        throw new Error(`unexpected method ${body.method}`);
      });
      vi.stubGlobal('fetch', fetchMock);
      mockQuery
        .mockResolvedValueOnce({ active: 108, standby: 209, penalized: 5, epoch: 117277, as_of: '2026-07-31T02:23:26Z' })
        .mockResolvedValueOnce({ epoch: 117277, round: 25477541, block_number: 105549903 });

      const req = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=50');
      const res = await GET(req);
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.data.missedRounds.measured).toBe(true);
      expect(json.data.missedRounds.value.missedCount).toBe(2);
      expect(json.data.missedRounds.value.epochRound).toBe(25501500);

      expect(json.data.networkConsensusConfig.measured).toBe(true);
      expect(json.data.networkConsensusConfig.value.epochLength).toBe(900);
      expect(json.data.networkConsensusConfig.value.period).toBe(2);

      expect(json.data.v2Block.measured).toBe(true);
      expect(json.data.v2Block.value.round).toBe(25501965);
      expect(json.data.v2Block.value.number).toBe(105574202);
      expect(json.data.v2Block.value.committed).toBe(false);

      // First observation for this chain in the process — no prior sample to diff against yet.
      expect(json.data.timeoutRate.measured).toBe(false);
      expect(json.data.timeoutRate.reason).toContain('No prior');
    });

    it('the second poll (after the v2Block TTL, with a prior sample recorded) measures a real timeout rate', async () => {
      let call = 0;
      const fetchMock = vi.fn(async (_url: string, init: any) => {
        const body = JSON.parse(init.body);
        if (body.method === 'XDPoS_getV2BlockByNumber') {
          call += 1;
          const sample = call === 1 ? { Number: 105574200, Round: 25501960 } : { Number: 105574205, Round: 25501970 };
          return mnResponse({ result: { ...sample, Committed: true } });
        }
        // Everything else can 404-shape reject cleanly — irrelevant to this test.
        return mnResponse({ error: { message: 'n/a' } });
      });
      vi.stubGlobal('fetch', fetchMock);

      const req1 = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=51');
      const json1 = await (await GET(req1)).json();
      expect(json1.data.timeoutRate.measured).toBe(false); // no prior sample yet

      // Force a fresh v2Block RPC fetch (simulating the TTL having elapsed)
      // WITHOUT clearing the separately-tracked previous-sample bookkeeping —
      // that persistence surviving the response-cache TTL is the whole point.
      memDelPrefix('xdpos-v2block:');

      const req2 = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=51');
      const json2 = await (await GET(req2)).json();

      expect(json2.data.timeoutRate.measured).toBe(true);
      expect(json2.data.timeoutRate.value.roundsElapsed).toBe(10);
      expect(json2.data.timeoutRate.value.blocksProduced).toBe(5);
      expect(json2.data.timeoutRate.value.timeoutRate).toBeCloseTo(0.5, 10);
    });

    it('degrades to unmeasured (never the registry constant) on an RPC timeout for the new fields', async () => {
      const abortError = new Error('The operation was aborted');
      abortError.name = 'TimeoutError';
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(abortError));

      const req = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=51');
      const json = await (await GET(req)).json();

      expect(json.data.missedRounds.measured).toBe(false);
      expect(json.data.missedRounds.reason).toContain('did not respond');
      expect(json.data.networkConsensusConfig.measured).toBe(false);
      expect(json.data.networkConsensusConfig.reason).toContain('did not respond');
      expect(json.data.v2Block.measured).toBe(false);
      expect(json.data.v2Block.reason).toContain('did not respond');
      // Never a silent fallback to the registry epochLength (900) presented as measured.
      expect(json.data.networkConsensusConfig.value).toBeNull();
    });

    it('#826 guard: chain 51\'s new RPC calls hit ITS OWN configured endpoint, never mainnet\'s', async () => {
      const fetchMock = vi.fn().mockResolvedValue(mnResponse({ result: { Number: 1, Round: 1, Committed: true } }));
      vi.stubGlobal('fetch', fetchMock);

      const req = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=51');
      await GET(req);

      const urlsCalled = fetchMock.mock.calls.map(([url]) => url);
      expect(urlsCalled.length).toBeGreaterThan(0);
      expect(urlsCalled.every((url) => url === 'https://rpc.apothem.network')).toBe(true);
      expect(urlsCalled.some((url) => url === 'https://rpc.xdc.network')).toBe(false);
    });

    it('caches missedRounds/networkConsensusConfig/v2Block independently — a second request within their TTLs adds no further calls', async () => {
      const fetchMock = vi.fn().mockResolvedValue(mnResponse({ result: { Number: 1, Round: 1, Committed: true } }));
      vi.stubGlobal('fetch', fetchMock);

      const req1 = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=51');
      await GET(req1);
      const callsAfterFirst = fetchMock.mock.calls.length;

      const req2 = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=51');
      await GET(req2);

      expect(fetchMock.mock.calls.length).toBe(callsAfterFirst);
    });
  });

  describe('#935/#942 part 2 — observed producers + rotation for chains without a configured RPC', () => {
    // #942: both fields now come from ONE shared ordered SELECT
    // (lib/observed-chain-activity.ts), not a second GROUP BY query — the
    // zero-address exclusion and the miner/blocks aggregation happen in JS
    // (deriveObservedProducerSet/deriveObservedRotation, already unit-tested
    // in __tests__/lib/xdpos-panel.test.ts), not as a bound SQL parameter.
    const CHAIN_747_ROWS = [
      // newest-first, matching a real `ORDER BY number DESC` result — 3
      // repeats of the observed 4-cycle, plus one zero-address gap block
      // that must never count as a 5th producer.
      { number: 16425, miner: '0x476ad27b00ab81391abf28d1df1e874880790763' },
      { number: 16424, miner: '0x951312719a8a501336ddd0fd2fdf4cd199733157' },
      { number: 16423, miner: '0xcdf377d06cd26a6db8d2e00ae46662e6421e148c' },
      { number: 16422, miner: '0x70f2c2aa31d12eda0cfe8015eeecffbb0deb87b2' },
      { number: 16421, miner: '0x0000000000000000000000000000000000000000' },
      { number: 16420, miner: '0x951312719a8a501336ddd0fd2fdf4cd199733157' },
      { number: 16419, miner: '0xcdf377d06cd26a6db8d2e00ae46662e6421e148c' },
      { number: 16418, miner: '0x70f2c2aa31d12eda0cfe8015eeecffbb0deb87b2' },
      { number: 16417, miner: '0x476ad27b00ab81391abf28d1df1e874880790763' },
    ];

    it('derives chain 747\'s real producer set from the shared ordered query, excluding the zero-address block', async () => {
      mockQuery.mockResolvedValueOnce({ max: 16425 }).mockResolvedValueOnce(CHAIN_747_ROWS);

      const req = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=747');
      const res = await GET(req);
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.data.liveQuorum).toBeNull();
      expect(json.data.observedProducers.measured).toBe(true);
      expect(json.data.observedProducers.value.producers).toHaveLength(4);
      expect(json.data.observedProducers.value.quorum).toBe(3);
      expect(json.data.observedProducers.value.quorum).not.toBe(73);
      expect(
        json.data.observedProducers.value.producers.some(
          (p: { miner: string }) => p.miner === '0x0000000000000000000000000000000000000000'
        )
      ).toBe(false);

      // ONE shared ordered SELECT, not a GROUP BY — no third bound param.
      const [rowsSql, rowsParams] = mockQuery.mock.calls[1]!;
      expect(rowsSql).toContain('ORDER BY number DESC');
      expect(rowsSql).not.toContain('GROUP BY');
      expect(rowsParams).toHaveLength(2);
    });

    it('also derives #942 part 2\'s observed rotation from the SAME query (one shared query, not a second one)', async () => {
      mockQuery.mockResolvedValueOnce({ max: 16425 }).mockResolvedValueOnce(CHAIN_747_ROWS);

      const req = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=747');
      const res = await GET(req);
      const json = await res.json();

      expect(json.data.observedRotation.measured).toBe(true);
      expect(json.data.observedRotation.value.cycleLength).toBe(4);
      // Only 2 mockQuery calls total — the rotation field did NOT trigger a
      // third DB round-trip; it was derived from the same rows.
      expect(mockQuery).toHaveBeenCalledTimes(2);
    });

    it('bounds the query to a fixed block window off the chain\'s own max(number), never scanning full history', async () => {
      mockQuery.mockResolvedValueOnce({ max: 227738 }).mockResolvedValueOnce([]);

      const req = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=34093');
      await GET(req);

      const [maxSql] = mockQuery.mock.calls[0]!;
      expect(maxSql).toContain('max(number)');
      expect(maxSql).toContain('FROM skynet.stats_blocks');

      const [rowsSql, rowsParams] = mockQuery.mock.calls[1]!;
      expect(rowsSql).toContain('number > $2');
      // windowStart = 227738 - 5000 = 222738.
      expect(rowsParams).toEqual([34093, 222738]);
    });

    it('falls back to unmeasured (both producers and rotation) when the chain has recorded no blocks at all', async () => {
      mockQuery.mockResolvedValueOnce(undefined);

      const req = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=999999');
      const res = await GET(req);
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.data.observedProducers.measured).toBe(false);
      expect(json.data.observedProducers.reason).toContain('999999');
      expect(json.data.observedProducers.reason.toLowerCase()).not.toContain('not available');
      expect(json.data.observedProducers.reason.toLowerCase()).not.toContain('no data');
      expect(json.data.observedRotation.measured).toBe(false);
      // Only the max(number) probe ran — no rows query for a chain with
      // nothing recorded.
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });

    it('falls back to unmeasured when the only rows in the window are the zero address', async () => {
      mockQuery
        .mockResolvedValueOnce({ max: 500 })
        .mockResolvedValueOnce([{ number: 500, miner: '0x0000000000000000000000000000000000000000' }]);

      const req = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=5555');
      const res = await GET(req);
      const json = await res.json();

      expect(json.data.observedProducers.measured).toBe(false);
      expect(json.data.observedRotation.measured).toBe(false);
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
      expect(json.data.observedRotation).toBeNull();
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
      expect(json.data.observedRotation).toBeNull();
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('caches the observed-producer result — a second request within the TTL does not re-query the DB', async () => {
      mockQuery
        .mockResolvedValueOnce({ max: 13491 })
        .mockResolvedValueOnce([{ number: 13491, miner: '0x951312719a8a501336ddd0fd2fdf4cd199733157' }]);

      const req1 = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=747');
      await GET(req1);
      const callsAfterFirst = mockQuery.mock.calls.length;

      const req2 = createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=747');
      await GET(req2);

      expect(mockQuery.mock.calls.length).toBe(callsAfterFirst);
    });
  });
});
