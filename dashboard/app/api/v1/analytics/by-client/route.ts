import { V1_ANALYTICS_BY_CLIENT_SQL } from '@/lib/db/queries/node-metrics';
import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { withErrorHandling } from '@/lib/errors';
import { z } from 'zod';

/**
 * GET /api/v1/analytics/by-client — Issue #103 item 2/3/5.
 *
 * Per-client-software (geth / erigon / reth / besu / nethermind) comparison
 * data for the /analytics "Performance by Client" section: sync speed
 * (block height delta), peer trends, RPC latency (p50/p95) and disk usage,
 * all bucketed over the same 24h/7d/30d/90d ranges as /api/v1/analytics.
 *
 * Deliberately a separate route rather than a new `metric` on the shared
 * /api/v1/analytics handler — that route is consumed elsewhere (dashboard
 * v2) and this reuses its bucketing pattern without touching its query
 * shape or existing tests.
 *
 * #854: this used to be a single GROUP BY over raw skynet.node_metrics and
 * spilled an external merge sort to disk at *every* range (27-100+MB/worker
 * — a Parallel Seq/Index Scan over up to ~1.8M rows x 3 workers, sorted for
 * the percentile_cont ordered-set aggregates AND for the GROUP BY itself).
 * Removing the percentiles alone was verified NOT sufficient — the
 * GROUP BY (bucket, client_type) scan of raw node_metrics spills regardless.
 *
 * The fix follows the #804 UNION shape (see fleet/status/route.ts's
 * peak_metrics CTE for the working precedent): skynet.node_metrics_hourly
 * (910 rows in production vs. 5.4M+ raw) answers the older part of any
 * range, and raw node_metrics is bounded to just the still-unrolled tail
 * (newer than the newest completed rollup bucket) — never the full
 * requested range. Both sides pre-aggregate to one row per (bucket, node)
 * *before* the outer GROUP BY/percentile_cont, so neither the union nor the
 * final aggregation ever sorts raw per-sample rows.
 *
 * Response shape changed deliberately as part of this fix (see inline
 * comments below on min_block and the p50/p95 rename):
 *   - avg_disk_used_gb / avg_disk_total_gb → avg_disk_percent. The hourly
 *     rollup never stored per-node disk GB (only avg/max disk *percent*,
 *     chain_data_size, database_size), so keeping the GB fields would have
 *     required a new migration (out of scope here — flagged to the
 *     maintainer instead of added). avg_disk_percent is available on both
 *     tiers and is exact on both (a straight, sample-weighted mean).
 *   - p50_latency_ms / p95_latency_ms → p50_node_latency_ms /
 *     p95_node_latency_ms. These now measure the percentile *across nodes'*
 *     per-bucket average latency ("half of geth nodes averaged under Xms
 *     this hour"), not across raw per-sample readings. That's the
 *     deliberate, cheap-to-compute semantics the #854 issue invited: an
 *     ordered-set aggregate over ~dozens of node-bucket rows never spills,
 *     the same aggregate over the raw samples in a bucket is exactly what
 *     spilled before. Renamed rather than left ambiguous per #854's "field
 *     names must not lie about what they measure."
 *   - avg_peers, avg_latency_ms, avg_disk_percent, max_block and min_peers
 *     are unchanged in meaning: each is either an exact carry-through of the
 *     rollup's own min/max, or a sample-count-weighted mean that exactly
 *     reconstructs the old straight AVG(...) over raw rows (verified against
 *     production, see PR description).
 *   - min_block is the one field with reduced precision on the *rolled-up*
 *     (aged >~1 rollup lag, currently ~24-26h) portion of a range:
 *     node_metrics_hourly has no min_block_height column (only avg/max), so
 *     the rollup side substitutes the hourly average as a proxy for that
 *     hour's minimum. This can miss a brief same-hour dip (e.g. a node
 *     restart) in *aged* data; the still-unrolled tail — which covers the
 *     endpoint's default 24h range in full — keeps the exact per-sample
 *     minimum. Adding a min_block_height rollup column would need a
 *     migration; flagged to the maintainer rather than added here.
 *
 * Bounded like its sibling: `range` is a fixed enum (no free-form interval).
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
  // to call. Applied to both the rollup's hourly `bucket` column (to
  // re-bucket 1h rollup rows into this endpoint's coarser 6h/1d/3d buckets)
  // and the raw tail's `collected_at`.
  const bucketExpr = (col: string) => `to_timestamp((extract(epoch from ${col})::bigint / $2::bigint) * $2::bigint)`;

  const query = V1_ANALYTICS_BY_CLIENT_SQL(bucketExpr);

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
