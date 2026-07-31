import { NextRequest, NextResponse } from 'next/server';
import { getObservedChainActivity } from '@/lib/observed-chain-activity';
import type { Measured } from '@/lib/measured-contract';
import type { ObservedProducerSet } from '@/lib/xdpos-panel';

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
          .filter((n) => Number.isInteger(n) && n > 0)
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
        return [chainId, activity.producers] as const;
      })
    );

    const producers: Record<number, Measured<ObservedProducerSet>> = {};
    for (const [chainId, measured] of results) producers[chainId] = measured;

    return NextResponse.json(
      { success: true, data: { producers }, timestamp: new Date().toISOString() },
      { headers: { 'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=60' } }
    );
  } catch (error: any) {
    console.error('observed-producers error:', error?.message);
    return NextResponse.json({ success: false, error: 'Failed to load observed producers' }, { status: 500 });
  }
}
