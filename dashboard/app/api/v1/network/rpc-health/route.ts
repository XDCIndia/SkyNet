import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import {
  aggregateProbeRows,
  mergeWithConfiguredEndpoints,
  getProbeEndpoints,
  getProbeRegion,
} from '@/lib/rpc-probes';

/**
 * GET /api/v1/network/rpc-health
 * Issue #491 — per-endpoint synthetic probe health (latency percentiles,
 * uptime, last status) aggregated from skynet.rpc_probe_results.
 *
 * Query params:
 *   window   — 1h | 6h | 24h | 7d (default 24h)
 *   endpoint — optional exact endpoint URL filter
 */

const WINDOWS: Record<string, string> = {
  '1h': '1 hour',
  '6h': '6 hours',
  '24h': '24 hours',
  '7d': '7 days',
};

// Hard cap on raw rows aggregated in-process (24h @ 60s × ~4 endpoints ≈ 6k).
const ROW_LIMIT = 50_000;

export async function GET(request: NextRequest) {
  try {
    // Authenticate request
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const { searchParams } = new URL(request.url);
    const windowParam = (searchParams.get('window') || '24h').toLowerCase();
    const endpointParam = searchParams.get('endpoint');

    const interval = WINDOWS[windowParam];
    if (!interval) {
      return NextResponse.json(
        { error: 'Invalid window. Allowed: 1h, 6h, 24h, 7d', code: 'INVALID_WINDOW' },
        { status: 400 }
      );
    }

    if (endpointParam !== null) {
      try {
        const u = new URL(endpointParam);
        if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('bad scheme');
      } catch {
        return NextResponse.json(
          { error: 'Invalid endpoint URL', code: 'INVALID_ENDPOINT' },
          { status: 400 }
        );
      }
    }

    const region = getProbeRegion();
    const endpoints = getProbeEndpoints();

    let rows: any[] = [];
    let storageReady = true;
    try {
      const sql = `
        SELECT endpoint_url, region, method, ts, latency_ms, ok, error, block_number
          FROM skynet.rpc_probe_results
         WHERE ts > NOW() - $1::interval
           ${endpointParam ? 'AND endpoint_url = $2' : ''}
         ORDER BY ts DESC
         LIMIT ${ROW_LIMIT}
      `;
      rows = await queryAll(sql, endpointParam ? [interval, endpointParam] : [interval]);
    } catch (err: any) {
      // Migration 108 not applied yet — degrade gracefully: report the
      // configured endpoints as "probe unavailable" instead of erroring.
      if (err?.message?.includes('does not exist')) {
        storageReady = false;
        rows = [];
      } else {
        throw err;
      }
    }

    const aggregates = aggregateProbeRows(rows);
    const merged = mergeWithConfiguredEndpoints(
      aggregates,
      endpointParam ? endpoints.filter((e) => e === endpointParam) : endpoints,
      region
    );

    return NextResponse.json({
      success: true,
      data: {
        window: windowParam,
        region,
        storageReady,
        endpoints: merged,
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error: any) {
    console.error('Error fetching RPC probe health:', error);

    return NextResponse.json(
      { error: 'Failed to fetch RPC probe health', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
