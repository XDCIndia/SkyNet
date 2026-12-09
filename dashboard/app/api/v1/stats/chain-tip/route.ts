import { NextRequest, NextResponse } from 'next/server';
import { getChainTip } from '@/lib/chain-tip';
import { parseChainIdParam } from '@/lib/validation';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/stats/chain-tip?chainId=5151
 *
 * #913 — the chain-level stalled-banner data this epic's "still open" list
 * named: `?net=5151` showed 12 nominal-looking rows on a 41h-dead chain
 * because Gate 0 (`deriveChainLiveness`, lib/stats-underperformance.ts) can
 * say "stalled" but the client had no number for *how* stalled. It had no
 * such number because `v_stats_network.blocks_fresh`/`avg_block_time_ms` and
 * the `blocks` WS channel's per-chain `recent` window are ALL computed under
 * the identical `first_seen_at >= NOW() - INTERVAL '1 hour'` guard
 * (schema.sql `v_stats_network`'s `recent_blocks` CTE and
 * `v_stats_charts`) — the instant a chain has been stalled over an hour,
 * that guard excludes its last block from every existing client-visible
 * source. This route is deliberately UNGUARDED: `ORDER BY number DESC LIMIT
 * 31` with no `first_seen_at` filter at all, so it still returns a real tip
 * even for a chain stalled for days (chain 5151 measured live at 44.5h and
 * climbing when this route was written).
 *
 * This is the ONLY new signal this feature adds — Gate 0's stalled/live
 * verdict itself is reused as-is from `buildChainVerdictContext` on the
 * client, never re-derived here or anywhere else (two disagreeing
 * definitions of "stalled" would be worse than either alone).
 *
 * `historical_period_ms` is this chain's OWN median-ish inter-block interval
 * over its last ~30 blocks (same positive-and-<=120s outlier guard as
 * v_stats_network's `block_times` CTE), used only to describe "how many of
 * this chain's own block periods has it missed" — never a constant, and
 * null whenever fewer than 2 usable intervals exist (a chain with 0-1 blocks
 * ever, or every interval landing outside the guard).
 *
 * Single `chainId`, not a comma list (unlike node-baselines/xdpos-panel's
 * plural `chainIds`): this data backs one banner scoped to the chain
 * currently on screen (`chartChainId` in StatsPageContent, same scoping as
 * XdposConsensusPanel/BlockPropagationPanel), never the whole registry.
 *
 * Deliberately does NOT touch lib/stats-payload.ts (shared by SSR and
 * ws-server.ts) — standalone client-fetched route, same precedent as phase
 * 2's `/api/v1/stats/xdpos-panel` and phase 3's `/api/v1/stats/node-baselines`.
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    // #981: parseChainIdParam bounds the value at Postgres `integer` range.
    // `Number.isInteger()` alone was not enough — Number('9'.repeat(21)) is 1e21,
    // for which isInteger() is true, so the value reached a bigint comparison and
    // Postgres's out-of-range error surfaced as a 500 instead of this 400.
    const chainId = parseChainIdParam(searchParams.get('chainId'));
    if (chainId === null) {
      return NextResponse.json(
        { success: false, error: 'chainId query parameter is required (a single positive integer within int32 range)' },
        { status: 400 }
      );
    }

    return NextResponse.json(
      {
        success: true,
        data: await getChainTip(chainId),
        timestamp: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30' } }
    );
  } catch (error: any) {
    console.error('chain-tip error:', error?.message);
    return NextResponse.json({ success: false, error: 'Failed to load chain tip' }, { status: 500 });
  }
}
