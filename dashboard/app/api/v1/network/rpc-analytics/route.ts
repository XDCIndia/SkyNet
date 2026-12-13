import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { getProbeRegion } from '@/lib/rpc-probes';
import { aggregateMethodStats, aggregateMethodTotals } from '@/lib/rpc-analytics';
import { RPC_ERROR_CLASSES } from '@/lib/rpc-error-taxonomy';

/**
 * GET /api/v1/network/rpc-analytics
 * Issue #702 — per-method RPC request analytics: request volume, p50/p95/p99
 * latency and error counts per upstream endpoint, with errors classified
 * into the error taxonomy (timeout, rate_limit, revert, malformed_request,
 * node_internal, network, unknown). Aggregated from
 * skynet.rpc_probe_results.
 *
 * Query params:
 *   window   — 1h | 6h | 24h | 7d (default 24h)
 *   method   — optional RPC method filter (e.g. eth_blockNumber)
 *   endpoint — optional exact endpoint URL filter
 */

const WINDOWS: Record<string, string> = {
  '1h': '1 hour',
  '6h': '6 hours',
  '24h': '24 hours',
  '7d': '7 days',
};

const METHOD_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;

// Hard cap on raw rows aggregated in-process (24h @ 60s × ~4 endpoints ×
// 5 methods ≈ 29k).
const ROW_LIMIT = 100_000;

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
    const methodParam = searchParams.get('method');
    const endpointParam = searchParams.get('endpoint');

    const interval = WINDOWS[windowParam];
    if (!interval) {
      return NextResponse.json(
        { error: 'Invalid window. Allowed: 1h, 6h, 24h, 7d', code: 'INVALID_WINDOW' },
        { status: 400 }
      );
    }

    if (methodParam !== null && !METHOD_NAME_RE.test(methodParam)) {
      return NextResponse.json(
        { error: 'Invalid method name', code: 'INVALID_METHOD' },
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

    const conditions: string[] = ['ts > NOW() - $1::interval'];
    const params: unknown[] = [interval];
    if (methodParam) {
      params.push(methodParam);
      conditions.push(`method = $${params.length}`);
    }
    if (endpointParam) {
      params.push(endpointParam);
      conditions.push(`endpoint_url = $${params.length}`);
    }

    let rows: any[] = [];
    let storageReady = true;
    try {
      const sql = `
        SELECT endpoint_url, region, method, ts, latency_ms, ok, error, block_number
          FROM skynet.rpc_probe_results
         WHERE ${conditions.join(' AND ')}
         ORDER BY ts DESC
         LIMIT ${ROW_LIMIT}
      `;
      rows = await queryAll(sql, params);
    } catch (err: any) {
      // Migration 108 not applied yet — degrade gracefully with empty stats
      // instead of erroring.
      if (err?.message?.includes('does not exist')) {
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
        taxonomy: RPC_ERROR_CLASSES,
        methods: aggregateMethodStats(rows),
        totals: aggregateMethodTotals(rows),
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error: any) {
    console.error('Error fetching RPC method analytics:', error);

    return NextResponse.json(
      { error: 'Failed to fetch RPC method analytics', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
