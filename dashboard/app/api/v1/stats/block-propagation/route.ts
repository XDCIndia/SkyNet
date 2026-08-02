import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { summarizePropagation, type BlockPropagationReport } from '@/lib/block-propagation-panel';
import { parseChainIdParam } from '@/lib/validation';

export const dynamic = 'force-dynamic';

const DEFAULT_WINDOW_BLOCKS = 200;
const MAX_WINDOW_BLOCKS = 500;

/**
 * GET /api/v1/stats/block-propagation?chainId=&windowBlocks=
 *
 * Server-side half of the #913 phase 4 block-propagation panel: reads the
 * live skynet.block_propagation table (5M+ rows, previously surfaced
 * nowhere on /stats — see lib/block-propagation-panel.ts's doc comment)
 * for the most recent `windowBlocks` distinct blocks on the requested
 * chain, and hands the raw (blockNumber, nodeId, propagationMs) rows to
 * the pure summarizePropagation() helper, which computes the honest
 * import-latency trend plus the (possibly `unmeasured`) per-block fleet
 * spread.
 *
 * Standalone client-fetched route, same shape as the phase-2 precedent
 * (app/api/v1/stats/xdpos-panel/route.ts) — deliberately does NOT touch
 * lib/stats-payload.ts or ws-server.ts (shared by SSR and the WS server).
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    // #981: bounded at Postgres `integer` range — see parseChainIdParam. The old
    // `Number.isInteger()` check passed 1e21 through to a bigint comparison, so an
    // oversized chainId returned a Postgres 500 rather than this 400.
    const chainId = parseChainIdParam(searchParams.get('chainId'));
    if (chainId === null) {
      return NextResponse.json(
        { success: false, error: 'chainId query parameter is required and must be a positive integer within int32 range' },
        { status: 400 }
      );
    }

    const windowBlocksRaw = searchParams.get('windowBlocks');
    const windowBlocksParsed = windowBlocksRaw != null ? parseInt(windowBlocksRaw, 10) : DEFAULT_WINDOW_BLOCKS;
    const windowBlocks =
      Number.isFinite(windowBlocksParsed) && windowBlocksParsed > 0
        ? Math.min(windowBlocksParsed, MAX_WINDOW_BLOCKS)
        : DEFAULT_WINDOW_BLOCKS;

    let rows: Array<{ block_number: string | number; node_id: string; propagation_ms: number }> = [];
    let tableReady = true;
    try {
      rows = await queryAll(
        `WITH recent_blocks AS (
           SELECT DISTINCT block_number
             FROM skynet.block_propagation
            WHERE chain_id = $1
            ORDER BY block_number DESC
            LIMIT $2
         )
         SELECT bp.block_number, bp.node_id::text AS node_id, bp.propagation_ms
           FROM skynet.block_propagation bp
           JOIN recent_blocks rb ON rb.block_number = bp.block_number
          WHERE bp.chain_id = $1`,
        [chainId, windowBlocks]
      );
    } catch (err: any) {
      // Migration 136 not applied yet on some environment — degrade instead of 500.
      if (err?.message?.includes('does not exist')) {
        tableReady = false;
        rows = [];
      } else {
        throw err;
      }
    }

    const reports: BlockPropagationReport[] = rows.map((r) => ({
      blockNumber: Number(r.block_number),
      nodeId: r.node_id,
      propagationMs: Number(r.propagation_ms),
    }));

    const summary = summarizePropagation(chainId, reports);

    return NextResponse.json(
      {
        success: true,
        data: { chainId, windowBlocks, tableReady, summary },
        timestamp: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30' } }
    );
  } catch (error: any) {
    console.error('block-propagation panel error:', error?.message);
    return NextResponse.json({ success: false, error: 'Failed to load block propagation data' }, { status: 500 });
  }
}
