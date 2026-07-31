import { NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';

export const dynamic = 'force-dynamic';

interface LastSeenRow {
  chain_id: number | string | null;
  last_seen: string | null;
}

/**
 * GET /api/v1/stats/dead-chains
 *
 * #925 step 3 — the chain board's "N chains have history but no live nodes"
 * disclosure. `nodes.network` (the WS/SSR `nodes` payload) already tells the
 * client WHICH chain ids have zero recently-reporting nodes right now
 * (`nodeCount === 0`, recomputed by `buildNodesMessageData` from the same
 * stale-filtered rows the table renders — see lib/stats-payload.ts). What it
 * does NOT carry is WHEN a dead chain last reported anything at all — the
 * `v_stats_network` aggregate has no `last_seen` column (it is entirely
 * derived from `v_stats_nodes`, itself already collapsed to one row per
 * node with no raw timestamp passed through the network-level GROUP BY).
 *
 * This route is deliberately standalone (same "don't touch lib/stats-
 * payload.ts / ws-server.ts unless unavoidable" precedent as chain-tip and
 * node-baselines): one cheap, UNGUARDED aggregate over the whole
 * `skynet.nodes` table (561 rows fleet-wide at last measurement — this is a
 * trivial GROUP BY, not a per-chain fan-out), returning every chain id's most
 * recent `last_seen` regardless of the 15-minute staleness window the main
 * table applies. The client only consults this for chain ids it has already
 * determined are dead (nodeCount === 0 in the `network` summary) — this
 * route does not itself decide "dead"; it only answers "when did this chain
 * last say anything", which is a fact, not a verdict.
 *
 * No query params: unlike node-baselines/chain-tip (scoped to the handful of
 * LIVE chains currently on screen), the dead-chain disclosure is fleet-wide
 * by construction (every chain `v_stats_network` has ever recorded), so
 * there is no bounded "chainIds of interest" list to accept — the aggregate
 * itself is the cheap part.
 */
export async function GET() {
  try {
    const rows = await queryAll<LastSeenRow>(
      `
      SELECT chain_id, MAX(last_seen) AS last_seen
      FROM skynet.nodes
      WHERE chain_id IS NOT NULL
      GROUP BY chain_id
      `
    );

    const lastSeenByChain: Record<string, string | null> = {};
    for (const row of rows) {
      if (row.chain_id == null) continue;
      const chainId = Number(row.chain_id);
      if (!Number.isFinite(chainId)) continue;
      lastSeenByChain[String(chainId)] = row.last_seen ?? null;
    }

    return NextResponse.json(
      { success: true, data: { lastSeenByChain }, timestamp: new Date().toISOString() },
      { headers: { 'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=60' } }
    );
  } catch (error: any) {
    console.error('dead-chains error:', error?.message);
    return NextResponse.json({ success: false, error: 'Failed to load dead-chain last-seen data' }, { status: 500 });
  }
}
