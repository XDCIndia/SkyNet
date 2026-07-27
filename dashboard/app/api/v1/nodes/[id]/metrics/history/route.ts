import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, isDashboardReadRequest } from '@/lib/auth';
import {
  retentionConfigFromEnv,
  splitRangeByTier,
  queryRollupHistory,
  fetchColdHistory,
  mergeMetricSeries,
  type MetricHistoryPoint,
} from '@/lib/metric-retention';

/**
 * GET /api/v1/nodes/[id]/metrics/history
 * Get time-series metrics history for a node
 * Query params: ?hours=24&interval=5m
 *
 * Issue #681: ranges that reach past the rollup window
 * (METRICS_ROLLUP_AFTER_HOURS, default 24h) transparently span the retention
 * tiers — recent data from raw skynet.node_metrics (bucketed by `interval`
 * as before), older data from the 1-hour warm rollups
 * (skynet.node_metrics_hourly, migration 198), and data past the warm window
 * from the S3 cold tier when configured. Warm/cold segments are always
 * hourly resolution regardless of `interval`.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // Authenticate request
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return unauthorizedResponse(auth.error);
      }
    }

    const { id } = await params;
    const { searchParams } = new URL(request.url);
    
    const hours = parseInt(searchParams.get('hours') || '24');
    const interval = searchParams.get('interval') || '5m';
    
    // Parse interval
    const intervalMinutes = parseInterval(interval);

    // #681: determine which retention tiers the requested range spans.
    const retentionCfg = retentionConfigFromEnv();
    const nowMs = Date.now();
    const fromMs = nowMs - hours * 3_600_000;
    const segments = splitRangeByTier(fromMs, nowMs, retentionCfg, nowMs);
    const rawSegment = segments.find((s) => s.tier === 'raw');
    const rollupSegment = segments.find((s) => s.tier === 'rollup');
    const coldSegment = segments.find((s) => s.tier === 'cold');
    
    // Get metrics history (raw tier; bounded to the raw segment when older
    // tiers cover the rest of the range)
    const result = await query(`
      SELECT 
        date_trunc('hour', collected_at) + 
          interval '${intervalMinutes} min' * 
          (extract(minute from collected_at)::int / ${intervalMinutes}) as timestamp,
        avg(block_height)::bigint as block_height,
        avg(peer_count)::int as peer_count,
        avg(cpu_percent)::numeric(5,2) as cpu_percent,
        avg(memory_percent)::numeric(5,2) as memory_percent,
        avg(disk_percent)::numeric(5,2) as disk_percent,
        avg(sync_percent)::numeric(5,2) as sync_percent,
        avg(rpc_latency_ms)::numeric(5,2) as rpc_latency_ms,
        avg(chain_data_size)::bigint as chain_data_size,
        avg(database_size)::bigint as database_size,
        avg(disk_read_bps)::numeric(14,2) as disk_read_bps,
        avg(disk_write_bps)::numeric(14,2) as disk_write_bps,
        avg(disk_iops)::numeric(10,2) as disk_iops,
        avg(net_rx_bps)::numeric(14,2) as net_rx_bps,
        avg(net_tx_bps)::numeric(14,2) as net_tx_bps
      FROM skynet.node_metrics
      WHERE node_id = $1
        AND collected_at >= $2
      GROUP BY 1
      ORDER BY 1 ASC
    `, [id, new Date(rawSegment ? rawSegment.fromMs : fromMs)]);

    const rawPoints: MetricHistoryPoint[] = result.rows.map(row => ({
      timestamp: row.timestamp instanceof Date ? row.timestamp.toISOString() : new Date(row.timestamp).toISOString(),
      block_height: parseInt(row.block_height) || 0,
      peer_count: parseInt(row.peer_count) || 0,
      cpu_percent: parseFloat(row.cpu_percent) || 0,
      memory_percent: parseFloat(row.memory_percent) || 0,
      disk_percent: parseFloat(row.disk_percent) || 0,
      sync_percent: parseFloat(row.sync_percent) || 100,
      rpc_latency_ms: parseFloat(row.rpc_latency_ms) || 0,
      chain_data_size: parseInt(row.chain_data_size) || 0,
      database_size: parseInt(row.database_size) || 0,
      // #699: host I/O & bandwidth series (0 when the agent doesn't report them)
      disk_read_bps: parseFloat(row.disk_read_bps) || 0,
      disk_write_bps: parseFloat(row.disk_write_bps) || 0,
      disk_iops: parseFloat(row.disk_iops) || 0,
      net_rx_bps: parseFloat(row.net_rx_bps) || 0,
      net_tx_bps: parseFloat(row.net_tx_bps) || 0,
    }));

    // #681: warm tier (1h rollups). Missing table (migration 198 not applied)
    // must not break the history query — fall back to raw-only.
    let rollupPoints: MetricHistoryPoint[] = [];
    if (rollupSegment) {
      try {
        rollupPoints = await queryRollupHistory(query, id, rollupSegment.fromMs, rollupSegment.toMs);
      } catch (rollupError: any) {
        console.warn('Metrics history: warm tier unavailable, continuing raw-only:', rollupError?.message);
      }
    }

    // #681: cold tier (S3). Disabled config or unreadable objects degrade to
    // whatever the hotter tiers returned.
    let coldPoints: MetricHistoryPoint[] = [];
    if (coldSegment && retentionCfg.coldTier.enabled) {
      try {
        coldPoints = await fetchColdHistory(query, retentionCfg, id, coldSegment.fromMs, coldSegment.toMs);
      } catch (coldError: any) {
        console.warn('Metrics history: cold tier unavailable, continuing without it:', coldError?.message);
      }
    }

    const tiersUsed = [
      rawPoints.length > 0 || segments.every((s) => s.tier === 'raw') ? 'raw' : null,
      rollupPoints.length > 0 ? 'rollup' : null,
      coldPoints.length > 0 ? 'cold' : null,
    ].filter(Boolean);

    return NextResponse.json({
      nodeId: id,
      hours,
      interval,
      // #681: which retention tiers served this query; warm/cold points are
      // always hourly resolution regardless of `interval`.
      tiers: tiersUsed,
      history: mergeMetricSeries(rawPoints, rollupPoints, coldPoints),
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('Error fetching metrics history:', error);
    
    return NextResponse.json(
      { error: 'Failed to fetch metrics history', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}

function parseInterval(interval: string): number {
  const match = interval.match(/^(\d+)([mhd])$/);
  if (!match) return 5;
  
  const value = parseInt(match[1]!);
  const unit = match[2];
  
  switch (unit) {
    case 'm': return value;
    case 'h': return value * 60;
    case 'd': return value * 60 * 24;
    default: return 5;
  }
}
