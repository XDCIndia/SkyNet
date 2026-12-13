import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { isBucketDimension, propagationBuckets, type PropagationBucket } from '@/lib/db/queries/block-propagation-buckets';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';

/**
 * GET /api/v1/network/propagation
 * Issue #750 — per-node block propagation latency matrix (nodes × recent
 * blocks) backing the PropagationHeatmap component on the network/census
 * dashboards. Aggregates skynet.block_propagation (migration 136).
 *
 * Query params:
 *   chainId — numeric chain id (default 50 = mainnet)
 *   blocks  — number of recent blocks (columns), 1..100 (default 25)
 *   nodes   — max nodes (rows) returned, 1..200 (default 40), slowest first
 *   by      — optional size|gas|txs (#1175): adds `buckets`, p50/p95 propagation
 *             per block-size / gas / tx-count bucket over the same blocks/nodes window
 */

const DEFAULT_CHAIN_ID = 50;
const DEFAULT_BLOCKS = 25;
const MAX_BLOCKS = 100;
const DEFAULT_NODES = 40;
const MAX_NODES = 200;

function parseIntParam(
  raw: string | null,
  fallback: number,
  min: number,
  max: number
): number | null {
  if (raw === null) return fallback;
  const n = parseInt(raw, 10);
  if (isNaN(n) || n < min || n > max) return null;
  return n;
}

/** Nearest-rank percentile over a small in-memory sample. */
function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx] ?? null;
}

export async function GET(request: NextRequest) {
  try {
    // Authenticate request (same contract as the other dashboard read routes)
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const { searchParams } = new URL(request.url);
    const chainId = parseIntParam(searchParams.get('chainId'), DEFAULT_CHAIN_ID, 1, 2 ** 31 - 1);
    const blockCount = parseIntParam(searchParams.get('blocks'), DEFAULT_BLOCKS, 1, MAX_BLOCKS);
    const nodeLimit = parseIntParam(searchParams.get('nodes'), DEFAULT_NODES, 1, MAX_NODES);

    const byRaw = searchParams.get('by');
    if (byRaw !== null && !isBucketDimension(byRaw)) {
      return NextResponse.json(
        { error: 'Invalid params. by: size | gas | txs', code: 'INVALID_PARAMS' },
        { status: 400 }
      );
    }

    if (chainId === null || blockCount === null || nodeLimit === null) {
      return NextResponse.json(
        {
          error: `Invalid params. chainId: positive int; blocks: 1..${MAX_BLOCKS}; nodes: 1..${MAX_NODES}`,
          code: 'INVALID_PARAMS',
        },
        { status: 400 }
      );
    }

    let rows: Array<{ node_id: string; name: string; block_number: string | number; propagation_ms: number }> = [];
    let storageReady = true;
    try {
      // Latest N distinct blocks on the chain, then each node's first-seen
      // cell for those blocks. Node names come from skynet.nodes.
      rows = await queryAll(
        `WITH recent_blocks AS (
           SELECT DISTINCT block_number
             FROM skynet.block_propagation
            WHERE chain_id = $1
            ORDER BY block_number DESC
            LIMIT $2
         ),
         cells AS (
           SELECT DISTINCT ON (bp.node_id, bp.block_number)
                  bp.node_id, bp.block_number, bp.propagation_ms
             FROM skynet.block_propagation bp
             JOIN recent_blocks rb ON rb.block_number = bp.block_number
            WHERE bp.chain_id = $1
            ORDER BY bp.node_id, bp.block_number, bp.received_at ASC
         )
         SELECT n.id::text AS node_id, n.name, c.block_number, c.propagation_ms
           FROM cells c
           JOIN skynet.nodes n ON n.id = c.node_id`,
        [chainId, blockCount]
      );
    } catch (err: any) {
      // Migration 136 not applied yet — degrade gracefully so the dashboard
      // can show a "run the migration" hint instead of a 500.
      if (err?.message?.includes('does not exist')) {
        storageReady = false;
        rows = [];
      } else {
        throw err;
      }
    }

    // #1175: optional bucketed view. Missing size_bytes (migration 281) or
    // block_propagation degrades to an empty, not-ready bucket set.
    let buckets: PropagationBucket[] | undefined;
    let bucketsReady = true;
    if (byRaw !== null && isBucketDimension(byRaw)) {
      try {
        buckets = await propagationBuckets(
          async (text, params) => ({ rows: await queryAll(text, params) }),
          byRaw,
          chainId,
          blockCount,
          nodeLimit
        );
      } catch (err: any) {
        if (!err?.message?.includes('does not exist')) throw err;
        bucketsReady = false;
        buckets = [];
      }
    }

    // Column set: the recent block numbers, newest first.
    const blocks = [...new Set(rows.map((r) => Number(r.block_number)))].sort((a, b) => b - a);
    const blockIndex = new Map(blocks.map((b, i) => [b, i]));

    // Pivot rows → per-node cell arrays aligned to `blocks`.
    const byNode = new Map<string, { id: string; name: string; cells: (number | null)[] }>();
    for (const row of rows) {
      let node = byNode.get(row.node_id);
      if (!node) {
        node = { id: row.node_id, name: row.name, cells: new Array(blocks.length).fill(null) };
        byNode.set(row.node_id, node);
      }
      const col = blockIndex.get(Number(row.block_number));
      if (col !== undefined) node.cells[col] = row.propagation_ms;
    }

    const nodes = [...byNode.values()]
      .map((node) => {
        const observed = node.cells.filter((ms): ms is number => ms !== null);
        const avgMs =
          observed.length > 0
            ? Math.round(observed.reduce((sum, ms) => sum + ms, 0) / observed.length)
            : null;
        return {
          id: node.id,
          name: node.name,
          cells: node.cells,
          coverage: observed.length,
          avgMs,
          p95Ms: percentile(observed, 95),
          maxMs: observed.length > 0 ? Math.max(...observed) : null,
        };
      })
      // Slowest average first — the heatmap surfaces laggards at the top.
      .sort((a, b) => (b.avgMs ?? -1) - (a.avgMs ?? -1))
      .slice(0, nodeLimit);

    const allObserved = nodes.flatMap((n) => n.cells.filter((ms): ms is number => ms !== null));
    const summary = {
      nodeCount: nodes.length,
      blockCount: blocks.length,
      avgMs:
        allObserved.length > 0
          ? Math.round(allObserved.reduce((sum, ms) => sum + ms, 0) / allObserved.length)
          : null,
      p95Ms: percentile(allObserved, 95),
    };

    return NextResponse.json({
      success: true,
      data: {
        storageReady,
        chainId,
        blocks,
        nodes,
        summary,
        ...(byRaw !== null ? { by: byRaw, buckets, bucketsReady } : {}),
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error: any) {
    console.error('Error fetching block propagation:', error);

    return NextResponse.json(
      { error: 'Failed to fetch block propagation', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
