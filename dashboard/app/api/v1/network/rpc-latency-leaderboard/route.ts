import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { getProbeEndpoints, getProbeRegion, type ProbeRow } from '@/lib/rpc-probes';
import { buildLatencyLeaderboard } from '@/lib/rpc-capacity';

/**
 * GET /api/v1/network/rpc-latency-leaderboard — Issue #704
 *
 * Public latency leaderboard for the public XDC RPC endpoints, built from
 * the synthetic probe rows in skynet.rpc_probe_results (#491/#702).
 * Endpoints are ranked by p50 latency (fastest first) with uptime and
 * p95/p99 tail latency; endpoints without successful probes in the window
 * are listed unranked at the end. No authentication — this is the public
 * counterpart of the authenticated /api/v1/network/rpc-analytics view.
 *
 * Query params:
 *   window — 1h | 6h | 24h | 7d (default 24h)
 */

const WINDOWS: Record<string, string> = {
  '1h': '1 hour',
  '6h': '6 hours',
  '24h': '24 hours',
  '7d': '7 days',
};

// 24h @ 60s × ~4 endpoints × 5 methods ≈ 29k rows — hard cap the scan.
const ROW_LIMIT = 100_000;

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const windowParam = (searchParams.get('window') || '24h').toLowerCase();

    const interval = WINDOWS[windowParam];
    if (!interval) {
      return NextResponse.json(
        { error: 'Invalid window. Allowed: 1h, 6h, 24h, 7d', code: 'INVALID_WINDOW' },
        { status: 400 }
      );
    }

    const region = getProbeRegion();

    let rows: ProbeRow[] = [];
    let storageReady = true;
    try {
      rows = await queryAll(
        `SELECT endpoint_url, region, method, ts, latency_ms, ok, error, block_number
           FROM skynet.rpc_probe_results
          WHERE ts > NOW() - $1::interval
          ORDER BY ts DESC
          LIMIT ${ROW_LIMIT}`,
        [interval]
      );
    } catch (err: any) {
      // Migration 108 not applied yet — degrade gracefully.
      if (typeof err?.message === 'string' && err.message.includes('does not exist')) {
        storageReady = false;
        rows = [];
      } else {
        throw err;
      }
    }

    return NextResponse.json({
      success: true,
      data: {
        window: windowParam,
        region,
        storageReady,
        leaderboard: buildLatencyLeaderboard(rows),
        configuredEndpoints: getProbeEndpoints(),
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error: any) {
    console.error('Error building RPC latency leaderboard:', error);
    return NextResponse.json(
      { error: 'Failed to build RPC latency leaderboard', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
