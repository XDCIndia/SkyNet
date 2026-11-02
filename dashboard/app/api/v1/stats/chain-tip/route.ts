import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { parseChainIdParam } from '@/lib/validation';

export const dynamic = 'force-dynamic';

interface ChainTipRow {
  last_block_number: string | number | null;
  last_block_ts: string | null;
  historical_period_ms: string | number | null;
}

/** 31 rows -> 30 usable intervals, same-shaped anti-outlier filter as
 *  v_stats_network's own block_times CTE (schema.sql) but with NO
 *  freshness window — see this route's own doc comment below for why that
 *  matters. */
const RECENT_BLOCK_LIMIT = 31;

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

    const rows = await queryAll<ChainTipRow>(
      `
      WITH recent AS (
        SELECT number, hash, block_ts
        FROM skynet.stats_blocks
        WHERE chain_id = $1
          AND number > 0
          AND block_ts > '2001-01-01'::timestamptz
        ORDER BY number DESC, hash
        LIMIT ${RECENT_BLOCK_LIMIT}
      ),
      intervals AS (
        SELECT block_ts,
               LAG(block_ts) OVER (ORDER BY number, hash) AS prev_ts
        FROM recent
      )
      SELECT
        MAX(number) AS last_block_number,
        MAX(block_ts) AS last_block_ts,
        (
          SELECT AVG(EXTRACT(EPOCH FROM (i.block_ts - i.prev_ts)) * 1000)
          FROM intervals i
          WHERE i.prev_ts IS NOT NULL
            AND i.block_ts > i.prev_ts
            AND i.block_ts - i.prev_ts <= INTERVAL '120 seconds'
        ) AS historical_period_ms
      FROM recent
      `,
      [chainId]
    );

    let row = rows[0];
    // Memory-only chains (lib/chains.ts persistBlocks=false) stop writing
    // stats_blocks, so the query above is empty (chain never persisted) or
    // frozen at the last persisted block until 7-day retention purges it. The
    // per-chain tip heartbeat (migration 299) is authoritative for them — use
    // it whenever it is ahead of (or replaces) the stats_blocks tip.
    const tip = await queryAll<ChainTipRow>(
      `SELECT number AS last_block_number, block_ts AS last_block_ts,
              block_period_ms AS historical_period_ms
       FROM skynet.chain_tip WHERE chain_id = $1`,
      [chainId]
    );
    const tipNumber = tip[0]?.last_block_number != null ? Number(tip[0].last_block_number) : null;
    const sbNumber = row?.last_block_number != null ? Number(row.last_block_number) : null;
    if (tipNumber != null && (sbNumber == null || tipNumber > sbNumber)) {
      row = tip[0];
    }

    const lastBlockNumber =
      row?.last_block_number != null ? Number(row.last_block_number) : null;
    const historicalPeriodMs =
      row?.historical_period_ms != null ? Number(row.historical_period_ms) : null;

    return NextResponse.json(
      {
        success: true,
        data: {
          chainId,
          lastBlockNumber: Number.isFinite(lastBlockNumber as number) ? lastBlockNumber : null,
          lastBlockTs: row?.last_block_ts ?? null,
          historicalPeriodMs:
            historicalPeriodMs != null && Number.isFinite(historicalPeriodMs) ? historicalPeriodMs : null,
        },
        timestamp: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30' } }
    );
  } catch (error: any) {
    console.error('chain-tip error:', error?.message);
    return NextResponse.json({ success: false, error: 'Failed to load chain tip' }, { status: 500 });
  }
}
