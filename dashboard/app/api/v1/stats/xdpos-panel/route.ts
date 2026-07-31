import { NextRequest, NextResponse } from 'next/server';
import { queryOne } from '@/lib/db';
import { getCurrentEpoch } from '@/lib/consensus-epoch';
import { chainSpecificRpcUrl } from '@/lib/rpc';
import { withCacheMem } from '@/lib/cache';
import { unmeasured, type Measured } from '@/lib/measured-contract';
import {
  MASTERNODE_SNAPSHOT_CHAIN_ID,
  validatorSetForChain,
  liveQuorumFromRpcResult,
  type ValidatorSetCounts,
  type LiveQuorumInfo,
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

    // The DB read and the live-RPC fetch are independent I/O — run them
    // concurrently rather than paying both latencies serially.
    const liveQuorumPromise = hasConfiguredRpc(chainId) ? getLiveQuorum(chainId) : Promise.resolve(null);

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

    return NextResponse.json(
      {
        success: true,
        data: { chainId, validatorSet, measuredEpoch, liveQuorum },
        timestamp: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'public, s-maxage=20, stale-while-revalidate=20' } }
    );
  } catch (error: any) {
    console.error('xdpos-panel error:', error?.message);
    return NextResponse.json({ success: false, error: 'Failed to load XDPoS panel data' }, { status: 500 });
  }
}
