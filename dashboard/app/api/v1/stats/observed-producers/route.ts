import { NextRequest, NextResponse } from 'next/server';
import { isValidChainId } from '@/lib/validation';
import { getObservedChainActivity } from '@/lib/observed-chain-activity';
import { measuredValue, unmeasured, type Measured } from '@/lib/measured-contract';
import type { ObservedProducerSet } from '@/lib/xdpos-panel';
import { hasConfiguredRpc, getNetworkConsensusConfig } from '@/lib/xdpos-rpc';
import { resolveSealingBasis, type SealingBasis } from '@/lib/observed-sealing';

export const dynamic = 'force-dynamic';

const MAX_CHAIN_IDS = 50;

/**
 * GET /api/v1/stats/observed-producers?chainIds=50,51,747,20931
 *
 * #942 part 1: batch, per-chain observed-producer sets for the node table's
 * role classification (`lib/stats-row.ts` `deriveNodeRole`) — "does this
 * node's coinbase belong to an address that has actually produced a block on
 * its chain". Unlike `/api/v1/stats/xdpos-panel` (chain-scoped, one chain at
 * a time, and skips this query entirely for chains with a configured RPC),
 * this route is called for EVERY live chain the node table renders
 * (StatsNodeTable's 'all' mode shows every chain simultaneously) and for
 * EVERY chain id regardless of RPC configuration — #942 part 1 applies
 * fleet-wide: chain 50/51 nodes need the same coinbase-vs-producer check as
 * 747/20931/5151/34093.
 *
 * Reuses `lib/observed-chain-activity.ts`'s `getObservedChainActivity` — the
 * SAME shared query + cache the xdpos-panel route uses for its
 * `observedProducers`/`observedRotation` fields (#942: "do not write a
 * second producer query"). This route only forwards the `.producers` half;
 * rotation is chain-scoped UI (XdposConsensusPanel), not needed fleet-wide.
 *
 * Response is keyed by chainId (a plain object with string keys, since JSON
 * has no numeric-object-key concept) — the client re-keys onto whatever
 * shape it needs (StatsPageContent parses back to Number(key)).
 *
 * #946: also returns `sealingWindow`, one `Measured<SealingBasis>` per
 * chain — the expected-turn-interval basis `lib/stats-row.ts`'s
 * `deriveNodeRole` needs to tell "produced recently" from "not currently
 * sealing" WITHOUT a fixed constant (mainnet's ~216s turn vs chain 747's
 * ~8s turn would otherwise both be judged against the same window). Period
 * comes from #944's `XDPoS_networkInformation` for chains with a configured
 * RPC (50/51 — the SAME cached fetch `xdpos-panel` uses, via
 * `lib/xdpos-rpc.ts`, never a second call), and from this route's own
 * `getObservedChainActivity(chainId).blockPeriodSeconds` (measured from
 * `skynet.stats_blocks`, no extra scan) everywhere else. Validator-set size
 * is always #935's observed producer count (`producers.value.producers.length`)
 * — the SAME field this route already returns, reused, not recomputed.
 * `unmeasured` (naming the missing input) when either side is unavailable —
 * per the epic's constraint, a chain with no observable basis cannot report
 * a sealing verdict at all, so the client must never treat a missing
 * `sealingWindow` as "not sealing".
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const raw = searchParams.get('chainIds');
    if (!raw) {
      return NextResponse.json(
        { success: false, error: 'chainIds query parameter is required (comma-separated chain ids)' },
        { status: 400 }
      );
    }

    const chainIds = Array.from(
      new Set(
        raw
          .split(',')
          .map((s) => Number(s.trim()))
          // #981: isValidChainId bounds at Postgres `integer`. Number.isInteger
          // alone let 1e21 through to a bigint comparison, so an oversized entry
          // returned a Postgres 500 instead of the 400 below.
          .filter(isValidChainId)
      )
    ).slice(0, MAX_CHAIN_IDS);

    if (chainIds.length === 0) {
      return NextResponse.json(
        { success: false, error: 'chainIds must contain at least one positive integer chain id' },
        { status: 400 }
      );
    }

    const results = await Promise.all(
      chainIds.map(async (chainId) => {
        const activity = await getObservedChainActivity(chainId);
        const validatorSetSize: Measured<number> = activity.producers.measured
          ? measuredValue(activity.producers.value.producers.length)
          : unmeasured<number>(activity.producers.reason);

        let period: Measured<number> = activity.blockPeriodSeconds;
        let periodSource: 'rpc_measured' | 'stats_blocks_measured' = 'stats_blocks_measured';
        if (hasConfiguredRpc(chainId)) {
          const networkConfig = await getNetworkConsensusConfig(chainId);
          if (networkConfig.measured) {
            period = measuredValue(networkConfig.value.period);
            periodSource = 'rpc_measured';
          } else {
            // No RPC-measured period available (e.g. a timed-out call) —
            // never silently fall back to the stats_blocks-measured period
            // for an RPC chain, since 50/51 do not accumulate enough of
            // their own coinbase-address gaps in this fleet's small
            // monitored sample to trust that estimate the way a fully
            // non-RPC chain's own producers do.
            period = networkConfig;
          }
        }

        const sealingWindow = resolveSealingBasis({ chainId, period, periodSource, validatorSetSize });
        return [chainId, activity.producers, sealingWindow] as const;
      })
    );

    const producers: Record<number, Measured<ObservedProducerSet>> = {};
    const sealingWindows: Record<number, Measured<SealingBasis>> = {};
    for (const [chainId, measuredProducers, sealingWindow] of results) {
      producers[chainId] = measuredProducers;
      sealingWindows[chainId] = sealingWindow;
    }

    return NextResponse.json(
      { success: true, data: { producers, sealingWindows }, timestamp: new Date().toISOString() },
      { headers: { 'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=60' } }
    );
  } catch (error: any) {
    console.error('observed-producers error:', error?.message);
    return NextResponse.json({ success: false, error: 'Failed to load observed producers' }, { status: 500 });
  }
}
