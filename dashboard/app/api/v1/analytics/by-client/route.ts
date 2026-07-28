import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { withErrorHandling } from '@/lib/errors';
import { z } from 'zod';

/**
 * GET /api/v1/analytics/by-client — Issue #103 item 2/3/5.
 *
 * Per-client-software (geth / erigon / reth / besu / nethermind) comparison
 * data for the /analytics "Performance by Client" section: sync speed
 * (block height delta), peer trends, RPC latency (p50/p95) and disk growth,
 * all bucketed over the same 24h/7d/30d/90d ranges as /api/v1/analytics.
 *
 * Deliberately a separate route rather than a new `metric` on the shared
 * /api/v1/analytics handler — that route is consumed elsewhere (dashboard
 * v2) and this reuses its bucketing pattern without touching its query
 * shape or existing tests.
 *
 * Bounded like its sibling: `range` is a fixed enum (no free-form interval),
 * and the query is a GROUP BY aggregate over an indexed
 * (node_id, collected_at) range — it never returns raw per-sample rows, so
 * result size is O(buckets x client types), not O(rows in node_metrics).
 */
const QuerySchema = z.object({
  range: z.enum(['24h', '7d', '30d', '90d']).default('24h'),
});

const RANGE_CONFIG: Record<string, { interval: string; bucket: string; bucketSeconds: number; totalSeconds: number }> = {
  '24h': { interval: '24 hours', bucket: '1 hour', bucketSeconds: 3600, totalSeconds: 24 * 3600 },
  '7d': { interval: '7 days', bucket: '6 hours', bucketSeconds: 6 * 3600, totalSeconds: 7 * 24 * 3600 },
  '30d': { interval: '30 days', bucket: '1 day', bucketSeconds: 24 * 3600, totalSeconds: 30 * 24 * 3600 },
  '90d': { interval: '90 days', bucket: '3 days', bucketSeconds: 3 * 24 * 3600, totalSeconds: 90 * 24 * 3600 },
};

async function getHandler(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const parsed = QuerySchema.safeParse({ range: searchParams.get('range') || '24h' });
  if (!parsed.success) {
    return NextResponse.json(
      { success: false, error: 'Invalid range. Allowed: 24h, 7d, 30d, 90d' },
      { status: 400 }
    );
  }
  const { range } = parsed.data;
  const { interval, bucket, bucketSeconds, totalSeconds } = RANGE_CONFIG[range]!;

  // Same portable epoch-floor bucketing as /api/v1/analytics (#802) — no
  // dependency on the TimescaleDB-only bucketing function that route used
  // to call (see its own #802 comment for why that never works here).
  const BUCKET_EXPR = `to_timestamp((extract(epoch from nm.collected_at)::bigint / $2::bigint) * $2::bigint)`;

  const query = `
    SELECT
      ${BUCKET_EXPR} as time,
      COALESCE(NULLIF(n.client_type, ''), 'unknown') as client_type,
      MIN(nm.block_height) as min_block,
      MAX(nm.block_height) as max_block,
      ROUND(AVG(nm.peer_count)::numeric, 2) as avg_peers,
      MIN(nm.peer_count) as min_peers,
      ROUND(AVG(nm.rpc_latency_ms)::numeric, 2) as avg_latency_ms,
      ROUND(percentile_cont(0.5) WITHIN GROUP (ORDER BY nm.rpc_latency_ms)::numeric, 2) as p50_latency_ms,
      ROUND(percentile_cont(0.95) WITHIN GROUP (ORDER BY nm.rpc_latency_ms)::numeric, 2) as p95_latency_ms,
      ROUND(AVG(nm.disk_used_gb)::numeric, 2) as avg_disk_used_gb,
      ROUND(AVG(nm.disk_total_gb)::numeric, 2) as avg_disk_total_gb,
      COUNT(DISTINCT nm.node_id) as node_count
    FROM skynet.node_metrics nm
    JOIN skynet.nodes n ON n.id = nm.node_id
    WHERE nm.collected_at > NOW() - $1::interval
    GROUP BY ${BUCKET_EXPR}, COALESCE(NULLIF(n.client_type, ''), 'unknown')
    ORDER BY time
  `;

  const rows = await queryAll(query, [interval, bucketSeconds]);

  return NextResponse.json({
    success: true,
    data: {
      range,
      interval: bucket,
      bucketSeconds,
      totalSeconds,
      timeseries: rows,
    },
  });
}

export const GET = withErrorHandling(getHandler);
