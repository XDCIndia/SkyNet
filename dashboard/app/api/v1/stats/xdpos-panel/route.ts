import { NextRequest, NextResponse } from 'next/server';
import { queryOne, queryAll } from '@/lib/db';
import { getCurrentEpoch } from '@/lib/consensus-epoch';
import { chainSpecificRpcUrl } from '@/lib/rpc';
import { withCacheMem } from '@/lib/cache';
import { unmeasured, type Measured } from '@/lib/measured-contract';
import {
  MASTERNODE_SNAPSHOT_CHAIN_ID,
  validatorSetForChain,
  liveQuorumFromRpcResult,
  deriveObservedProducerSet,
  ZERO_ADDRESS,
  type ValidatorSetCounts,
  type LiveQuorumInfo,
  type ObservedProducerSet,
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

async function fetchLiveQuorumUncached(chainId: number): Promise<Measured<LiveQuorumInfo>> {
  // chainSpecificRpcUrl(), never getRpcUrl() — getRpcUrl() silently falls
  // back to mainnet for any chain without its own rpcEnvKey (#826), which
  // would report mainnet's masternode set mislabeled as this chain's.
  const rpcUrl = chainSpecificRpcUrl(chainId);
  if (!rpcUrl) {
    return unmeasured<LiveQuorumInfo>(
      `Chain ${chainId} has no dedicated RPC endpoint configured (chainSpecificRpcUrl returned null) — cannot measure its live masternode set.`
    );
  }

  let response: Response;
  try {
    response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'XDPoS_getMasternodesByNumber',
        params: ['latest'],
      }),
      signal: AbortSignal.timeout(LIVE_QUORUM_RPC_TIMEOUT_MS),
    });
  } catch (err: any) {
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return unmeasured<LiveQuorumInfo>(
      timedOut
        ? `Chain ${chainId}'s RPC endpoint did not respond to XDPoS_getMasternodesByNumber within ${LIVE_QUORUM_RPC_TIMEOUT_MS}ms.`
        : `Chain ${chainId}'s RPC request for XDPoS_getMasternodesByNumber failed: ${err?.message ?? String(err)}.`
    );
  }

  if (!response.ok) {
    return unmeasured<LiveQuorumInfo>(
      `Chain ${chainId}'s RPC endpoint responded with HTTP ${response.status} to XDPoS_getMasternodesByNumber.`
    );
  }

  let json: any;
  try {
    json = await response.json();
  } catch (err: any) {
    return unmeasured<LiveQuorumInfo>(
      `Chain ${chainId}'s RPC endpoint returned a non-JSON response to XDPoS_getMasternodesByNumber.`
    );
  }

  if (json?.error) {
    return unmeasured<LiveQuorumInfo>(
      `Chain ${chainId}'s RPC endpoint returned a JSON-RPC error for XDPoS_getMasternodesByNumber: ${json.error.message ?? 'unknown error'}.`
    );
  }

  return liveQuorumFromRpcResult(chainId, json?.result);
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

    // The DB read(s) and the live-RPC fetch are independent I/O — run them
    // concurrently rather than paying every latency serially.
    const liveQuorumPromise = hasConfiguredRpc(chainId) ? getLiveQuorum(chainId) : Promise.resolve(null);
    // #935: observed producers is tier 2 of the basis priority — only
    // meaningful for chains without a live-RPC answer (tier 1), so it is
    // skipped entirely for 50/51 rather than doing DB work whose result the
    // client would never use.
    const observedProducersPromise = !hasConfiguredRpc(chainId)
      ? getObservedProducers(chainId)
      : Promise.resolve(null);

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

    return NextResponse.json(
      {
        success: true,
        data: { chainId, validatorSet, measuredEpoch, liveQuorum, observedProducers },
        timestamp: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'public, s-maxage=20, stale-while-revalidate=20' } }
    );
  } catch (error: any) {
    console.error('xdpos-panel error:', error?.message);
    return NextResponse.json({ success: false, error: 'Failed to load XDPoS panel data' }, { status: 500 });
  }
}
