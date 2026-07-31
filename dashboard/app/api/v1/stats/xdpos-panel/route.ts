import { NextRequest, NextResponse } from 'next/server';
import { queryOne, queryAll } from '@/lib/db';
import { getCurrentEpoch } from '@/lib/consensus-epoch';
import { chainSpecificRpcUrl } from '@/lib/rpc';
import { withCacheMem, memGet, memSet } from '@/lib/cache';
import { unmeasured, type Measured } from '@/lib/measured-contract';
import {
  MASTERNODE_SNAPSHOT_CHAIN_ID,
  validatorSetForChain,
  liveQuorumFromRpcResult,
  deriveObservedProducerSet,
  missedRoundsFromRpcResult,
  networkConsensusConfigFromRpcResult,
  v2BlockFromRpcResult,
  deriveTimeoutRate,
  ZERO_ADDRESS,
  type ValidatorSetCounts,
  type LiveQuorumInfo,
  type ObservedProducerSet,
  type MissedRoundsInfo,
  type NetworkConsensusConfig,
  type V2BlockInfo,
  type V2BlockSample,
  type TimeoutRateInfo,
} from '@/lib/xdpos-panel';

export const dynamic = 'force-dynamic';

// #921 — live masternode-count/quorum fetch. Short timeout so a dead/slow
// RPC degrades this endpoint fast rather than hanging the panel (the health
// endpoint was 700ms this week from an unbounded query; /api/v1/nodes once
// rode a 30s statement timeout into production — this must not repeat that
// with a network call). Cached for LIVE_QUORUM_CACHE_TTL_MS via lib/cache.ts's
// in-memory TTL+in-flight-dedup cache (withCacheMem — #18/#298), so this
// external call runs at most once per TTL window process-wide, never per
// request.
const LIVE_QUORUM_RPC_TIMEOUT_MS = 2_500;
const LIVE_QUORUM_CACHE_TTL_MS = 20_000;

/**
 * Shared low-level XDPoS JSON-RPC caller (#941) — every method this route
 * fetches (getMasternodesByNumber, and #941's getMissedRoundsInEpochByBlockNum
 * / networkInformation / getV2BlockByNumber) goes through this one place for
 * URL resolution, timeout and error-message shape, so the four fetchers
 * cannot drift into subtly different failure behaviour.
 *
 * chainSpecificRpcUrl(), never getRpcUrl() — getRpcUrl() silently falls back
 * to mainnet for any chain without its own rpcEnvKey (#826), which would
 * report mainnet's consensus state mislabeled as this chain's — the worst
 * possible version of that bug for data this sensitive (misattributing real
 * validator misbehaviour to the wrong operators).
 */
async function callXdposRpc(
  chainId: number,
  method: string,
  params: unknown[],
  timeoutMs: number
): Promise<{ ok: true; result: unknown } | { ok: false; reason: string }> {
  const rpcUrl = chainSpecificRpcUrl(chainId);
  if (!rpcUrl) {
    return {
      ok: false,
      reason: `Chain ${chainId} has no dedicated RPC endpoint configured (chainSpecificRpcUrl returned null) — cannot measure ${method}.`,
    };
  }

  let response: Response;
  try {
    response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err: any) {
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return {
      ok: false,
      reason: timedOut
        ? `Chain ${chainId}'s RPC endpoint did not respond to ${method} within ${timeoutMs}ms.`
        : `Chain ${chainId}'s RPC request for ${method} failed: ${err?.message ?? String(err)}.`,
    };
  }

  if (!response.ok) {
    return { ok: false, reason: `Chain ${chainId}'s RPC endpoint responded with HTTP ${response.status} to ${method}.` };
  }

  let json: any;
  try {
    json = await response.json();
  } catch {
    return { ok: false, reason: `Chain ${chainId}'s RPC endpoint returned a non-JSON response to ${method}.` };
  }

  if (json?.error) {
    return {
      ok: false,
      reason: `Chain ${chainId}'s RPC endpoint returned a JSON-RPC error for ${method}: ${json.error.message ?? 'unknown error'}.`,
    };
  }

  return { ok: true, result: json?.result };
}

async function fetchLiveQuorumUncached(chainId: number): Promise<Measured<LiveQuorumInfo>> {
  const call = await callXdposRpc(chainId, 'XDPoS_getMasternodesByNumber', ['latest'], LIVE_QUORUM_RPC_TIMEOUT_MS);
  if (!call.ok) return unmeasured<LiveQuorumInfo>(call.reason);
  return liveQuorumFromRpcResult(chainId, call.result as any);
}

/**
 * Cached wrapper around fetchLiveQuorumUncached — both the success AND the
 * unmeasured-with-reason outcome are cached for the same TTL, so a dead RPC
 * is retried at most once per window rather than on every request (and a
 * live one isn't re-fetched on every request either). Never caches a STALE
 * value as if it were fresh: on cache expiry the next request re-fetches,
 * it does not keep serving the old value past its TTL.
 */
function getLiveQuorum(chainId: number): Promise<Measured<LiveQuorumInfo>> {
  return withCacheMem(`xdpos-live-quorum:${chainId}`, LIVE_QUORUM_CACHE_TTL_MS, () =>
    fetchLiveQuorumUncached(chainId)
  );
}

/** Whether this chain has its own configured RPC endpoint at all — a cheap, env-value-free check so chains with none (5151, 34093, every unregistered chain) never even attempt a fetch chainSpecificRpcUrl() would refuse anyway. */
function hasConfiguredRpc(chainId: number): boolean {
  return chainSpecificRpcUrl(chainId) !== null;
}

// ---------------------------------------------------------------------------
// #941 — missed rounds, measured epoch/period, round + commit status +
// derived timeout rate. Every one of these is TIER 1 ONLY (no observed/
// registry fallback the way quorum has): for chains without a configured RPC,
// callXdposRpc() above short-circuits to `unmeasured` with the no-RPC reason
// before any network I/O, so these fetchers are safe to call unconditionally
// for every chain id — no `hasConfiguredRpc` gate needed at the call site.
// Same short timeout + withCacheMem discipline as #921/#935 above.
// ---------------------------------------------------------------------------
const MISSED_ROUNDS_CACHE_TTL_MS = 20_000;
const V2_BLOCK_CACHE_TTL_MS = 20_000;
// Consensus config (epochLength/period) is effectively static per chain
// (changes only on a hardfork) — a much longer TTL than the two above is
// deliberate, not an oversight.
const NETWORK_INFO_CACHE_TTL_MS = 300_000;
// How long the previous XDPoS_getV2BlockByNumber sample is retained for the
// timeout-rate delta (memGet/memSet, NOT withCacheMem — this is cross-cycle
// bookkeeping, not a response cache). Long enough to bridge a few
// V2_BLOCK_CACHE_TTL_MS windows of low traffic without living forever.
const V2_BLOCK_PREV_SAMPLE_TTL_SECONDS = 600;

async function fetchMissedRoundsUncached(chainId: number): Promise<Measured<MissedRoundsInfo>> {
  const call = await callXdposRpc(
    chainId,
    'XDPoS_getMissedRoundsInEpochByBlockNum',
    ['latest'],
    LIVE_QUORUM_RPC_TIMEOUT_MS
  );
  if (!call.ok) return unmeasured<MissedRoundsInfo>(call.reason);
  return missedRoundsFromRpcResult(chainId, call.result as any);
}

/** Cached wrapper — mirrors getLiveQuorum's caching discipline above. */
function getMissedRounds(chainId: number): Promise<Measured<MissedRoundsInfo>> {
  return withCacheMem(`xdpos-missed-rounds:${chainId}`, MISSED_ROUNDS_CACHE_TTL_MS, () =>
    fetchMissedRoundsUncached(chainId)
  );
}

async function fetchNetworkConsensusConfigUncached(chainId: number): Promise<Measured<NetworkConsensusConfig>> {
  const call = await callXdposRpc(chainId, 'XDPoS_networkInformation', [], LIVE_QUORUM_RPC_TIMEOUT_MS);
  if (!call.ok) return unmeasured<NetworkConsensusConfig>(call.reason);
  return networkConsensusConfigFromRpcResult(chainId, call.result as any);
}

/** Cached wrapper — long TTL (NETWORK_INFO_CACHE_TTL_MS), consensus config essentially never changes outside a hardfork. */
function getNetworkConsensusConfig(chainId: number): Promise<Measured<NetworkConsensusConfig>> {
  return withCacheMem(`xdpos-network-info:${chainId}`, NETWORK_INFO_CACHE_TTL_MS, () =>
    fetchNetworkConsensusConfigUncached(chainId)
  );
}

async function fetchV2BlockUncached(chainId: number): Promise<Measured<V2BlockInfo>> {
  const call = await callXdposRpc(chainId, 'XDPoS_getV2BlockByNumber', ['latest'], LIVE_QUORUM_RPC_TIMEOUT_MS);
  if (!call.ok) return unmeasured<V2BlockInfo>(call.reason);
  return v2BlockFromRpcResult(chainId, call.result as any);
}

/** Cached wrapper — mirrors getLiveQuorum's caching discipline above. */
function getV2Block(chainId: number): Promise<Measured<V2BlockInfo>> {
  return withCacheMem(`xdpos-v2block:${chainId}`, V2_BLOCK_CACHE_TTL_MS, () => fetchV2BlockUncached(chainId));
}

function v2BlockPrevSampleKey(chainId: number): string {
  return `xdpos-v2block-prev-sample:${chainId}`;
}

/**
 * Derive the timeout rate from the current v2Block measurement plus whatever
 * sample this process previously recorded for the chain (memGet/memSet,
 * separate from the withCacheMem response cache above — this persists across
 * TTL cycles so consecutive polls can be diffed). Never fabricates a rate
 * from a single sample: the first observation for a chain in this process
 * (or after V2_BLOCK_PREV_SAMPLE_TTL_SECONDS of inactivity) is `unmeasured`
 * naming that a prior sample is required, exactly like every other
 * `unmeasured` reason in this route — never a fallback to 0%/100%.
 */
function getTimeoutRate(chainId: number, v2Block: Measured<V2BlockInfo>): Measured<TimeoutRateInfo> {
  if (!v2Block.measured) {
    return unmeasured<TimeoutRateInfo>(
      `No current XDPoS_getV2BlockByNumber measurement for chain ${chainId} to derive a timeout rate from: ${v2Block.reason}`
    );
  }

  const key = v2BlockPrevSampleKey(chainId);
  const prev = memGet<V2BlockSample>(key);
  const curr: V2BlockSample = {
    round: v2Block.value.round,
    number: v2Block.value.number,
    measuredAt: v2Block.value.measuredAt,
  };
  memSet(key, curr, V2_BLOCK_PREV_SAMPLE_TTL_SECONDS);

  if (!prev) {
    return unmeasured<TimeoutRateInfo>(
      `No prior XDPoS_getV2BlockByNumber sample has been recorded yet for chain ${chainId} in this process — a timeout rate needs two samples taken over time.`
    );
  }

  return deriveTimeoutRate(chainId, prev, curr);
}

// #935 — observed-producer quorum, tier 2 of the basis priority order (tier
// 1 is the live-RPC path above; tier 3 is the client's existing registry/
// assumed-default rendering, untouched). Bounded to the most recent
// OBSERVED_PRODUCER_WINDOW_BLOCKS blocks for this chain so the GROUP BY never
// scans a chain's full history — skynet.stats_blocks has 1M+ rows fleet-wide
// and some single chains carry 200k+ (measured: chain 34093). Both queries
// go through idx_stats_blocks_chain_number (chain_id, number DESC), the same
// index v_stats_network's freshness queries rely on; EXPLAIN ANALYZE against
// production (2026-07-31) measured ~6-85ms per chain at this window size,
// worst case (87637, cold cache) 272ms at a 20,000-block window — halving
// the window to 5,000 blocks (still 5+ XDPoS epochs at the 900-block
// default) brought the same chain down to ~6ms. Cached via withCacheMem
// (#921's own pattern) so this runs at most once per TTL window per chain,
// never per request — the same discipline that keeps this endpoint far
// under the 700ms health-endpoint regression and the 30s /api/v1/nodes
// statement-timeout incident this epic explicitly must not repeat.
const OBSERVED_PRODUCER_WINDOW_BLOCKS = 5_000;
const OBSERVED_PRODUCER_CACHE_TTL_MS = 60_000;

async function fetchObservedProducersUncached(chainId: number): Promise<Measured<ObservedProducerSet>> {
  const tipRow = await queryOne<{ max: string | number | null }>(
    `SELECT max(number) AS max FROM skynet.stats_blocks WHERE chain_id = $1`,
    [chainId]
  );
  const tip = tipRow?.max != null ? Number(tipRow.max) : null;
  if (tip == null || !Number.isFinite(tip)) {
    return unmeasured<ObservedProducerSet>(
      `No blocks have ever been recorded for chain ${chainId} in skynet.stats_blocks — nothing to derive an observed validator set from.`
    );
  }

  const windowStart = Math.max(0, tip - OBSERVED_PRODUCER_WINDOW_BLOCKS);
  const rows = await queryAll<{ miner: string | null; blocks: string | number }>(
    `SELECT miner, count(*) AS blocks
     FROM skynet.stats_blocks
     WHERE chain_id = $1
       AND number > $2
       AND miner IS NOT NULL
       AND miner <> $3
     GROUP BY miner
     ORDER BY count(*) DESC`,
    [chainId, windowStart, ZERO_ADDRESS]
  );

  return deriveObservedProducerSet({
    chainId,
    producerCounts: rows.map((r) => ({ miner: r.miner, blocks: Number(r.blocks) })),
    windowStartBlock: windowStart + 1,
    windowEndBlock: tip,
  });
}

/**
 * Cached wrapper — mirrors getLiveQuorum's withCacheMem usage above. A
 * longer TTL than the live-RPC path (60s vs 20s) is deliberate: the observed
 * set is a DB read of historical blocks, not a live chain-head fetch, and a
 * validator set does not churn block-to-block — there is no freshness
 * argument for re-querying as often as the live path does.
 */
function getObservedProducers(chainId: number): Promise<Measured<ObservedProducerSet>> {
  return withCacheMem(`xdpos-observed-producers:${chainId}`, OBSERVED_PRODUCER_CACHE_TTL_MS, () =>
    fetchObservedProducersUncached(chainId)
  );
}

/**
 * GET /api/v1/stats/xdpos-panel?chainId=
 *
 * Server-side half of the #913 phase 2 XDPoS consensus panel: the two
 * fields that need a DB round-trip (the real validator set, and the
 * measured-epoch reference for the cross-check) rather than being
 * derivable client-side from the WS `nodes`/`blocks` payloads already on
 * the page. Epoch-progress arithmetic itself (block height ÷ registry
 * epochLength) stays client-side, computed by the pure
 * `computeEpochProgress`/`crossCheckEpoch` in lib/xdpos-panel.ts against
 * the `measuredEpoch` this route returns.
 *
 * Both DB reads are skipped entirely for any chainId other than
 * MASTERNODE_SNAPSHOT_CHAIN_ID (50): skynet.masternode_snapshots has no
 * chain_id column and its single-chain collector only ever observes
 * mainnet, so querying it for another chain would silently return
 * mainnet's rows mislabeled as that chain's.
 *
 * Deliberately does NOT touch lib/stats-payload.ts (shared by SSR and
 * ws-server.ts) — this is a standalone client-side fetch from the new panel
 * component, not part of that contract.
 *
 * #921: for chains with a configured RPC (chainSpecificRpcUrl(chainId) !==
 * null — today 50 and 51), this also fetches the live active masternode
 * count and derives quorum from it (`liveQuorum`), replacing the false
 * registry-derived "73 of 108" the panel used to show for chain 51. Chains
 * without a configured RPC get `liveQuorum: null` — the client falls back to
 * #920's unchanged registry_verified/registry_unverified/assumed_default
 * labelling for those. A failed/timed-out/malformed RPC response never
 * falls through to the registry constant: it surfaces as `liveQuorum:
 * { measured: false, reason: '...' }` naming the actual cause.
 *
 * #935: for chains WITHOUT a configured RPC, this also fetches the
 * observed-producer set from skynet.stats_blocks (`observedProducers`) —
 * tier 2 of the basis priority order (measured live RPC > observed
 * producers > assumed default). `observedProducers` is null for chains 50/51
 * (they already have a live-RPC answer, so this tier never applies to them —
 * #921/#922's behaviour for those two chains is untouched by this addition).
 * For every other chain it is `Measured<ObservedProducerSet>`: a real value
 * when at least one non-zero-address block producer was observed in the
 * sample window, `unmeasured` when the chain has produced nothing observable
 * at all — the client then falls back to tier 3, exactly as before this
 * change.
 *
 * #941 (XDPoS core consensus): four more fields, all TIER 1 ONLY — no
 * observed/registry fallback exists for any of them, unlike quorum above.
 * For chains without a configured RPC each is `Measured<T>` with
 * `measured: false` and a reason naming the no-RPC cause (never `null`,
 * never a fabricated zero):
 *   - `missedRounds` — XDPoS_getMissedRoundsInEpochByBlockNum: which
 *     validator missed which round this epoch. An empty MissedRounds array
 *     from a live response is a REAL measured 0 (`missedCount: 0`), visually
 *     and structurally distinct from `unmeasured` (see
 *     lib/xdpos-panel.ts's missedRoundsFromRpcResult doc comment).
 *   - `networkConsensusConfig` — XDPoS_networkInformation: measured
 *     epochLength/period, closing part of #924 for chains 50/51. The client
 *     reconciles this against lib/chains.ts's registry value via
 *     resolveEpochLength()/crossCheckEpochLength() rather than one silently
 *     overriding the other.
 *   - `v2Block` — XDPoS_getV2BlockByNumber: Round alongside Number, and the
 *     real `Committed` boolean of the latest observed block.
 *   - `timeoutRate` — derived from the current `v2Block` sample and whatever
 *     sample this process previously recorded for the chain; `unmeasured`
 *     (naming "no prior sample yet") on the first observation, never a
 *     fabricated rate from a single data point.
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const chainIdRaw = searchParams.get('chainId');
    const chainId = chainIdRaw != null ? Number(chainIdRaw) : NaN;
    if (!Number.isInteger(chainId) || chainId <= 0) {
      return NextResponse.json(
        { success: false, error: 'chainId query parameter is required and must be a positive integer' },
        { status: 400 }
      );
    }

    let counts: ValidatorSetCounts | null = null;
    let measuredEpoch: number | null = null;

    // The DB read(s) and the live-RPC fetches are independent I/O — run them
    // all concurrently rather than paying every latency serially (#941: "up
    // to three RPC calls... batch or cache them together rather than issuing
    // them per request" — fired together here, and each independently cached
    // via withCacheMem so none of them re-hits the network per HTTP request).
    const liveQuorumPromise = hasConfiguredRpc(chainId) ? getLiveQuorum(chainId) : Promise.resolve(null);
    // #935: observed producers is tier 2 of the basis priority — only
    // meaningful for chains without a live-RPC answer (tier 1), so it is
    // skipped entirely for 50/51 rather than doing DB work whose result the
    // client would never use.
    const observedProducersPromise = !hasConfiguredRpc(chainId)
      ? getObservedProducers(chainId)
      : Promise.resolve(null);
    // #941: missed rounds / measured epoch-period / round+commit are TIER 1
    // ONLY (no tier-2/3 fallback) — called unconditionally for every chain
    // id. callXdposRpc() itself short-circuits to `unmeasured` with the
    // no-RPC reason for chains without a configured endpoint, without any
    // network I/O, so there is no cost to calling these for e.g. chain 747.
    const missedRoundsPromise = getMissedRounds(chainId);
    const networkConsensusConfigPromise = getNetworkConsensusConfig(chainId);
    const v2BlockPromise = getV2Block(chainId);

    if (chainId === MASTERNODE_SNAPSHOT_CHAIN_ID) {
      const row = await queryOne<{
        active: string | number;
        standby: string | number;
        penalized: string | number;
        epoch: number;
        as_of: string;
      }>(`
        WITH latest AS (
          SELECT MAX(epoch) AS epoch FROM skynet.masternode_snapshots
        )
        SELECT
          COUNT(*) FILTER (WHERE status = 'active') AS active,
          COUNT(*) FILTER (WHERE status = 'standby') AS standby,
          COUNT(*) FILTER (WHERE status = 'penalized') AS penalized,
          (SELECT epoch FROM latest) AS epoch,
          MAX(collected_at) AS as_of
        FROM skynet.masternode_snapshots
        WHERE epoch = (SELECT epoch FROM latest)
      `);
      if (row && row.epoch != null) {
        counts = {
          active: Number(row.active),
          standby: Number(row.standby),
          penalized: Number(row.penalized),
          epoch: Number(row.epoch),
          asOf: row.as_of,
        };
      }

      const current = await getCurrentEpoch();
      measuredEpoch = current?.epoch ?? null;
    }

    const validatorSet = validatorSetForChain(chainId, counts);
    const liveQuorum = await liveQuorumPromise;
    const observedProducers = await observedProducersPromise;
    const missedRounds = await missedRoundsPromise;
    const networkConsensusConfig = await networkConsensusConfigPromise;
    const v2Block = await v2BlockPromise;
    // Depends on v2Block (needs its round/number to diff against the
    // previously recorded sample) — computed after v2Block resolves, not
    // fired concurrently with it above.
    const timeoutRate = getTimeoutRate(chainId, v2Block);

    return NextResponse.json(
      {
        success: true,
        data: {
          chainId,
          validatorSet,
          measuredEpoch,
          liveQuorum,
          observedProducers,
          missedRounds,
          networkConsensusConfig,
          v2Block,
          timeoutRate,
        },
        timestamp: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'public, s-maxage=20, stale-while-revalidate=20' } }
    );
  } catch (error: any) {
    console.error('xdpos-panel error:', error?.message);
    return NextResponse.json({ success: false, error: 'Failed to load XDPoS panel data' }, { status: 500 });
  }
}
