/**
 * GET /api/v2/network/health
 * Unified API Gateway — fleet health summary
 * Issue #14: Unified API Gateway
 *
 * Returns: max block, avg sync, total peers, online/offline/syncing counts
 */

import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { V2_NETWORK_HEALTH_SQL } from '@/lib/db/queries/node-metrics';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': process.env.CORS_ORIGINS || '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key',
};

// #1078-style short cache: public endpoint, so bound DB load.
const CACHE_TTL_MS = 5000;
let cached: { body: unknown; ts: number } | null = null;

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

export async function GET(_request: NextRequest) {
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return NextResponse.json(cached.body, { headers: CORS_HEADERS });
  }
  try {
    const result = await query(V2_NETWORK_HEALTH_SQL);

    const row = result.rows[0] ?? {};

    const body = {
        success: true,
        health: {
          totalNodes:      row.total_nodes    ?? 0,
          onlineNodes:     row.online_nodes   ?? 0,
          offlineNodes:    row.offline_nodes  ?? 0,
          syncingNodes:    row.syncing_nodes  ?? 0,
          maxBlockHeight:  row.max_block_height  ?? 0,
          avgBlockHeight:  row.avg_block_height  ?? 0,
          avgSyncPercent:  row.avg_sync_percent  ?? 0,
          totalPeers:      row.total_peers    ?? 0,
          avgPeers:        row.avg_peers      ?? 0,
          timestamp:       new Date().toISOString(),
        },
    };
    cached = { body, ts: Date.now() };
    return NextResponse.json(body, { headers: CORS_HEADERS });
  } catch (error: any) {
    console.error('[v2/network/health] error:', error.message);
    return NextResponse.json(
      { success: false, error: error.message },
      { status: 500, headers: CORS_HEADERS }
    );
  }
}
