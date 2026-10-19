import { NextRequest, NextResponse } from 'next/server';
import { V1_ANALYTICS_UPTIME_SQL, V1_ANALYTICS_PEERS_SQL, V1_ANALYTICS_BLOCKS_SQL, V1_ANALYTICS_LATENCY_SQL, V1_ANALYTICS_CPU_SQL, V1_ANALYTICS_MEMORY_SQL, V1_ANALYTICS_DISK_SQL, V1_ANALYTICS_SUMMARY_SQL } from '@/lib/db/queries/node-metrics';
import { queryAll } from '@/lib/db';
import { withErrorHandling } from '@/lib/errors';
import { z } from 'zod';

// Query params schema
const AnalyticsQuerySchema = z.object({
  nodeId: z.string().uuid().optional(),
  range: z.enum(['24h', '7d', '30d', '90d']).default('24h'),
  metric: z.enum(['uptime', 'peers', 'blocks', 'latency', 'cpu', 'memory', 'disk']).default('uptime'),
});

/**
 * GET /api/v1/analytics
 * Get historical metrics data for time-series charts
 */
async function getHandler(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  
  const params = AnalyticsQuerySchema.parse({
    nodeId: searchParams.get('nodeId') || undefined,
    range: searchParams.get('range') || '24h',
    metric: searchParams.get('metric') || 'uptime',
  });

  // Determine time interval based on range. `bucketSeconds` is the bucket
  // width fed to the portable (non-TimescaleDB) bucketing expression below;
  // `bucket` stays a human-readable label for the response payload only.
  const rangeConfig: Record<string, { interval: string; bucket: string; bucketSeconds: number }> = {
    '24h': { interval: '24 hours', bucket: '1 hour', bucketSeconds: 3600 },
    '7d': { interval: '7 days', bucket: '6 hours', bucketSeconds: 6 * 3600 },
    '30d': { interval: '30 days', bucket: '1 day', bucketSeconds: 24 * 3600 },
    '90d': { interval: '90 days', bucket: '3 days', bucketSeconds: 3 * 24 * 3600 },
  };

  const { interval, bucket, bucketSeconds } = rangeConfig[params.range]!;

  // Plain-Postgres time bucketing (#802): the TimescaleDB-only bucketing
  // function this route used to call requires an extension that is not
  // installed on this database (see migrations/021_timescaledb.up.sql, which
  // no-ops without it). This buckets by flooring the Unix epoch to a
  // fixed-width window — equivalent to that function for the fixed widths
  // used here (1h/6h/1d/3d) and works on any plain Postgres. $2 is
  // bucketSeconds (a plain number).
  const BUCKET_EXPR = `to_timestamp((extract(epoch from collected_at)::bigint / $2::bigint) * $2::bigint)`;

  // Build query based on metric type
  let query: string;
  let queryParams: unknown[] = [interval];

  const nodeFilter = params.nodeId ? 'AND node_id = $3' : '';
  switch (params.metric) {
    case 'uptime':
      query = V1_ANALYTICS_UPTIME_SQL(BUCKET_EXPR, nodeFilter);
      queryParams.push(bucketSeconds);
      if (params.nodeId) queryParams.push(params.nodeId);
      break;

    case 'peers':
      query = V1_ANALYTICS_PEERS_SQL(BUCKET_EXPR, nodeFilter);
      queryParams.push(bucketSeconds);
      if (params.nodeId) queryParams.push(params.nodeId);
      break;

    case 'blocks':
      query = V1_ANALYTICS_BLOCKS_SQL(BUCKET_EXPR, nodeFilter);
      queryParams.push(bucketSeconds);
      if (params.nodeId) queryParams.push(params.nodeId);
      break;

    case 'latency':
      query = V1_ANALYTICS_LATENCY_SQL(BUCKET_EXPR, nodeFilter);
      queryParams.push(bucketSeconds);
      if (params.nodeId) queryParams.push(params.nodeId);
      break;

    case 'cpu':
      query = V1_ANALYTICS_CPU_SQL(BUCKET_EXPR, nodeFilter);
      queryParams.push(bucketSeconds);
      if (params.nodeId) queryParams.push(params.nodeId);
      break;

    case 'memory':
      query = V1_ANALYTICS_MEMORY_SQL(BUCKET_EXPR, nodeFilter);
      queryParams.push(bucketSeconds);
      if (params.nodeId) queryParams.push(params.nodeId);
      break;

    case 'disk':
      query = V1_ANALYTICS_DISK_SQL(BUCKET_EXPR, nodeFilter);
      queryParams.push(bucketSeconds);
      if (params.nodeId) queryParams.push(params.nodeId);
      break;

    default:
      return NextResponse.json(
        { success: false, error: 'Invalid metric type' },
        { status: 400 }
      );
  }

  const data = await queryAll(query, queryParams);

  // Also get summary statistics
  const summaryQuery = V1_ANALYTICS_SUMMARY_SQL(params.nodeId ? 'AND node_id = $2' : '');
  const summaryParams: unknown[] = [interval];
  if (params.nodeId) summaryParams.push(params.nodeId);
  
  const [summary] = await queryAll(summaryQuery, summaryParams);

  return NextResponse.json({
    success: true,
    data: {
      metric: params.metric,
      range: params.range,
      interval: bucket,
      timeseries: data,
      summary: {
        nodeCount: parseInt(summary.node_count || '0'),
        earliest: summary.earliest,
        latest: summary.latest,
        totalMetrics: parseInt(summary.total_metrics || '0'),
      },
    },
  });
}

export const GET = withErrorHandling(getHandler);
