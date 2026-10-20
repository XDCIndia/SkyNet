import { NextRequest, NextResponse } from 'next/server';
import { queryOne } from '@/lib/db';
import { parseChainIdParam } from '@/lib/validation';
import { getCurrentEpoch } from '@/lib/consensus-epoch';
import { getChainConfig } from '@/lib/chains';
import { getChainValidatorSetCounts } from '@/lib/chain-masternode-snapshot';
import { withCacheMem, memGet, memSet } from '@/lib/cache';
import { getObservedChainActivity } from '@/lib/observed-chain-activity';
import { measuredValue, unmeasured, type Measured } from '@/lib/measured-contract';
import { callXdposRpc, hasConfiguredRpc, getNetworkConsensusConfig } from '@/lib/xdpos-rpc';
import {
  resolveSealingBasis,
  deriveStaleProducers,
  assessRotationReliability,
  type SealingBasis,
  type StaleProducer,
} from '@/lib/observed-sealing';
import {
  MASTERNODE_SNAPSHOT_CHAIN_ID,
  validatorSetForChain,
  liveQuorumFromRpcResult,
  missedRoundsFromRpcResult,
  v2BlockFromRpcResult,
  deriveTimeoutRate,
  type ValidatorSetCounts,
  type LiveQuorumInfo,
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

// `callXdposRpc`/`hasConfiguredRpc` moved to lib/xdpos-rpc.ts (#946) — the
// fleet-wide `/api/v1/stats/observed-producers` route needs the same
// XDPoS_networkInformation fetch (via `getNetworkConsensusConfig`, also
// moved there) for its sealing-window derivation, and duplicating the RPC
// caller a second time would let the two drift. Imported at the top of this
// file; behaviour is unchanged (same cache key prefix `xdpos-network-info:`,
// same timeout/error shape).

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
// assumed-default rendering, untouched). #942 part 2 adds observed ROTATION
// order + deviations from the SAME query (non-RPC chains only — see
// `observedRotation` below). Both now come from `lib/observed-chain-
// activity.ts`'s `getObservedChainActivity`, a single shared query+cache
// (window/index/TTL discipline documented there) — this route no longer
// runs its own inline GROUP BY for producer counts (#942: "do not write a
// second producer query").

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
 * #942 part 2: `observedRotation` — same null-for-50/51 gating as
 * `observedProducers` above (computed from the SAME query via
 * `getObservedChainActivity`, not a second one). For chains without a
 * configured RPC, `Measured<ObservedRotationInfo>`: the rotation cycle
 * established from the earliest distinct producers observed in the window,
 * plus any later block that deviated from it. Labelled "observed" by the
 * client, never conflated with #941's authoritative `missedRounds` (which is
 * what 50/51 use instead) — see lib/xdpos-panel.ts's
 * OBSERVED_ROTATION_BASIS_NOTE for the three caveats every render of this
 * must carry.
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
    // #981: bounded at Postgres `integer` range — see parseChainIdParam. The old
    // `Number.isInteger()` check let 1e21 through to a bigint comparison, turning an
    // oversized chainId into a Postgres 500 instead of this 400.
    const chainId = parseChainIdParam(searchParams.get('chainId'));
    if (chainId === null) {
      return NextResponse.json(
        { success: false, error: 'chainId query parameter is required and must be a positive integer within int32 range' },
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
    // #935/#942 part 2: observed producers + rotation are tier 2 of the
    // basis priority — only meaningful for chains without a live-RPC answer
    // (tier 1), so this (one shared query, see lib/observed-chain-
    // activity.ts) is skipped entirely for 50/51 rather than doing DB work
    // whose result the client would never use.
    const observedActivityPromise = !hasConfiguredRpc(chainId) ? getObservedChainActivity(chainId) : null;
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
          SELECT MAX(epoch) AS epoch FROM skynet.masternode_snapshots WHERE chain_id = 50
        )
        SELECT
          COUNT(*) FILTER (WHERE status = 'active') AS active,
          COUNT(*) FILTER (WHERE status = 'standby') AS standby,
          COUNT(*) FILTER (WHERE status = 'penalized') AS penalized,
          (SELECT epoch FROM latest) AS epoch,
          MAX(collected_at) AS as_of
        FROM skynet.masternode_snapshots
        WHERE chain_id = 50 AND epoch = (SELECT epoch FROM latest)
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
    } else if (getChainConfig(chainId).masternodeSnapshotRpc) {
      // #1192: chain_id-keyed snapshots for chains polled over XDPoS RPC (net2030).
      counts = await getChainValidatorSetCounts(chainId);
      measuredEpoch = counts?.epoch ?? null;
    }

    const validatorSet = validatorSetForChain(chainId, counts);
    const liveQuorum = await liveQuorumPromise;
    const observedActivity = await observedActivityPromise;
    const observedProducers = observedActivity?.producers ?? null;
    const observedRotation = observedActivity?.rotation ?? null;
    const missedRounds = await missedRoundsPromise;
    const networkConsensusConfig = await networkConsensusConfigPromise;
    const v2Block = await v2BlockPromise;
    // Depends on v2Block (needs its round/number to diff against the
    // previously recorded sample) — computed after v2Block resolves, not
    // fired concurrently with it above.
    const timeoutRate = getTimeoutRate(chainId, v2Block);

    // #947 — the Validator Rotation tile's per-block "expected X got Y"
    // deviations do not fit the full window (live-measured 2026-08-01: every
    // non-RPC chain with production showed MORE deviations than full cycles
    // observed, 2.6x-7.15x). `rotationReliability` states that measured
    // unfit-ness explicitly rather than letting the client render an
    // unbounded, untrustworthy deviations list. `staleProducers` is the
    // signal #947 asks to fall back to instead: which cycle members have
    // produced NOTHING within this chain's own #946 sealing window — a real,
    // defensible fact, reusing the SAME window arithmetic #946 already
    // derives (never a second threshold invented for this tile).
    let rotationReliability: { reliable: boolean; reason: string } | null = null;
    let staleProducers: StaleProducer[] | null = null;
    let sealingWindow: Measured<SealingBasis> | null = null;
    if (observedRotation?.measured) {
      rotationReliability = assessRotationReliability(observedRotation.value);
      const validatorSetSize: Measured<number> = observedProducers?.measured
        ? measuredValue(observedProducers.value.producers.length)
        : unmeasured<number>(observedProducers?.reason ?? `No observed producer set for chain ${chainId}.`);
      sealingWindow = resolveSealingBasis({
        chainId,
        period: observedActivity?.blockPeriodSeconds ?? unmeasured<number>(`No observed activity for chain ${chainId}.`),
        periodSource: 'stats_blocks_measured',
        validatorSetSize,
      });
      if (sealingWindow.measured && observedProducers?.measured) {
        const lastByAddress = new Map(
          observedProducers.value.producers
            .filter((p): p is typeof p & { lastBlockNumber: number; lastBlockTs: string } =>
              p.lastBlockNumber != null && p.lastBlockTs != null
            )
            .map((p) => [p.miner, { lastBlockNumber: p.lastBlockNumber, lastBlockTs: p.lastBlockTs }])
        );
        staleProducers = deriveStaleProducers({
          cycle: observedRotation.value.cycle,
          lastByAddress,
          windowSeconds: sealingWindow.value.windowSeconds,
          toleranceTurns: sealingWindow.value.toleranceTurns,
          nowMs: Date.now(),
        });
      }
    }

    return NextResponse.json(
      {
        success: true,
        data: {
          chainId,
          validatorSet,
          measuredEpoch,
          liveQuorum,
          observedProducers,
          observedRotation,
          rotationReliability,
          staleProducers,
          sealingWindow,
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
