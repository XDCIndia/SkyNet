import { NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';

export const dynamic = 'force-dynamic';

interface Row {
  chain_id: number | string | null;
  client_type: string | null;
  client_version: string | null;
  sync_mode: string | null;
  gc_mode: string | null;
  state_scheme: string | null;
}

/**
 * GET /api/v1/stats/client-matrix
 *
 * Fleet-wide client × chain entries, independent of the per-chain WebSocket
 * narrowing (RT-SERVER-2) and the SSR per-chain filter. The `/stats` drill-in
 * — and especially a direct `?net=` deep link — only carries the selected
 * chain in its WS/SSR payload, so the client × chain matrix (a fleet-level
 * artifact) has no fleet-wide source there. This route is that source: one row
 * per active node with its client type/version + reported sync flags (#1851),
 * plus the active chain-id column set.
 *
 * Projection carries no IP or node identity (name/ip/coinbase are not
 * selected), so no anon masking is needed. `is_active` matches the page's own
 * `clientMatrixEntries` filter (n.active) so the single-chain matrix and the
 * fleet ('all') matrix count the same nodes.
 */
export async function GET() {
  try {
    const rows = await queryAll<Row>(
      `SELECT chain_id, client_type, client_version, sync_mode, gc_mode, state_scheme
       FROM skynet.v_stats_nodes
       WHERE is_active AND chain_id IS NOT NULL`
    );
    const entries = rows.map((r) => ({
      chainId: Number(r.chain_id),
      clientType: r.client_type ?? null,
      clientVersion: r.client_version ?? null,
      syncMode: r.sync_mode ?? null,
      gcMode: r.gc_mode ?? null,
      stateScheme: r.state_scheme ?? null,
    }));
    const chainIds = Array.from(new Set(entries.map((e) => e.chainId))).sort((a, b) => a - b);
    return NextResponse.json(
      { success: true, data: { entries, chainIds }, timestamp: new Date().toISOString() },
      { headers: { 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30' } }
    );
  } catch (error: any) {
    console.error('client-matrix error:', error?.message);
    return NextResponse.json({ success: false, error: 'Failed to load client matrix' }, { status: 500 });
  }
}
