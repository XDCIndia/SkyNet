import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import {
  authenticateRequest,
  unauthorizedResponse, authFailureResponse,
  serverErrorResponse,
  isDashboardReadRequest,
} from '@/lib/auth';

export const dynamic = 'force-dynamic';

function tableMissing(error: any): boolean {
  return error?.code === '42P01';
}

/**
 * GET /api/v1/peers/census
 * P2P network census from the discv4 crawler (issue #489). Read-only for the
 * dashboard and any valid API key. Rate-limited by the global middleware.
 *
 * Query params:
 * - alive: 'true' to restrict to currently-live peers
 * - limit: 1–500, default 200
 */
export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const { searchParams } = new URL(request.url);
    const aliveOnly = searchParams.get('alive') === 'true';
    const limitRaw = parseInt(searchParams.get('limit') || '200', 10);
    const limit = Number.isNaN(limitRaw) ? 200 : Math.min(500, Math.max(1, limitRaw));

    const summaryResult = await query(
      `SELECT
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE alive)::int AS alive,
         COUNT(*) FILTER (WHERE alive AND last_seen > NOW() - INTERVAL '1 hour')::int AS alive_last_hour,
         COUNT(DISTINCT ip) FILTER (WHERE alive)::int AS unique_ips_alive,
         MAX(last_probed) AS last_crawl_at
       FROM skynet.p2p_peers`
    );

    const bySourceResult = await query(
      `SELECT source, COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE alive)::int AS alive
       FROM skynet.p2p_peers
       GROUP BY source
       ORDER BY source`
    );

    const peersResult = await query(
      `SELECT node_id, enode, ip, udp_port, tcp_port, client_version, source,
              alive, consecutive_misses, rtt_ms, first_seen, last_seen, last_probed
       FROM skynet.p2p_peers
       ${aliveOnly ? 'WHERE alive' : ''}
       ORDER BY alive DESC, last_seen DESC NULLS LAST, rtt_ms ASC NULLS LAST
       LIMIT $1`,
      [limit]
    );

    // #1132: an empty table means the crawler has never written, not "0 peers".
    if ((summaryResult.rows[0]?.total ?? 0) === 0) {
      return NextResponse.json(
        { success: true, measured: false, status: 'unmeasured', summary: null, bySource: [], peers: [], count: 0 },
        { headers: { 'Cache-Control': 'public, max-age=60' } }
      );
    }

    return NextResponse.json(
      {
        success: true,
        measured: true,
        summary: summaryResult.rows[0] ?? null,
        bySource: bySourceResult.rows,
        peers: peersResult.rows,
        count: peersResult.rows.length,
      },
      {
        headers: {
          'Cache-Control': 'public, max-age=60',
        },
      }
    );
  } catch (error: any) {
    if (tableMissing(error)) {
      return NextResponse.json(
        { success: false, error: 'p2p_peers table missing — run migration 115' },
        { status: 503 }
      );
    }
    console.error('Peers census error:', error?.message);
    return serverErrorResponse();
  }
}
