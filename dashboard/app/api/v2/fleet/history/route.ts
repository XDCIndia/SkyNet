import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import {
  FleetHistoryResponse,
  resolveGranularityMinutes,
} from '@/lib/types/fleet-history';

export const dynamic = 'force-dynamic';

const MAX_RANGE_DAYS = 30;

/**
 * GET /api/v2/fleet/history?start=ISO&end=ISO&nodeIds=...
 * Returns time-bucketed fleet health history for charting.
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const startParam = searchParams.get('start');
    const endParam = searchParams.get('end');
    const nodeIdsParam = searchParams.get('nodeIds');

    if (!startParam || !endParam) {
      return NextResponse.json(
        { error: 'Missing required parameters: start, end' },
        { status: 400 }
      );
    }

    const start = new Date(startParam);
    const end = new Date(endParam);

    if (isNaN(start.getTime()) || isNaN(end.getTime())) {
      return NextResponse.json(
        { error: 'Invalid start or end timestamp' },
        { status: 400 }
      );
    }

    if (end.getTime() <= start.getTime()) {
      return NextResponse.json(
        { error: 'end must be after start' },
        { status: 400 }
      );
    }

    const rangeMs = end.getTime() - start.getTime();
    const maxRangeMs = MAX_RANGE_DAYS * 24 * 60 * 60 * 1000;
    if (rangeMs > maxRangeMs) {
      return NextResponse.json(
        { error: `Range exceeds ${MAX_RANGE_DAYS} days` },
        { status: 400 }
      );
    }

    const granularityMinutes = resolveGranularityMinutes(rangeMs);
    const nodeIds = nodeIdsParam
      ? nodeIdsParam.split(',').map((s) => s.trim()).filter(Boolean)
      : null;

    const nodeFilter = nodeIds?.length ? 'AND nm.node_id = ANY($3::uuid[])' : '';
    const nodeFilterAlerts = nodeIds?.length ? 'AND (a.node_id = ANY($3::uuid[]) OR a.node_id IS NULL)' : '';
    const nodeFilterIncidents = nodeIds?.length ? 'AND (i.node_id = ANY($3::uuid[]) OR i.node_id IS NULL)' : '';
    const nodeFilterCommands = nodeIds?.length ? 'AND cq.node_id = ANY($3::uuid[])' : '';

    const metricsParams = nodeIds?.length
      ? [start, end, nodeIds, granularityMinutes]
      : [start, end, granularityMinutes];
    const eventParams = nodeIds?.length
      ? [start, end, nodeIds, granularityMinutes]
      : [start, end, granularityMinutes];

    const metricsQuery = `
      WITH buckets AS (
        SELECT generate_series(
          $1::timestamptz,
          $2::timestamptz,
          INTERVAL '1 minute' * $${nodeIds?.length ? 4 : 3}
        ) AS bucket_end
      ),
      latest_per_node AS (
        SELECT DISTINCT ON (b.bucket_end, nm.node_id)
          b.bucket_end,
          nm.node_id,
          nm.health_score,
          nm.block_height,
          nm.peer_count
        FROM buckets b
        JOIN skynet.node_metrics nm
          -- The lower bound is load-bearing, not cosmetic. Without it each
          -- bucket joins every node_metrics row since the beginning of time,
          -- which is O(buckets x table) and hit the statement timeout on a
          -- 3.5M-row table — the endpoint 500'd for any real range. A node with
          -- no sample inside the lookback is treated as absent for that bucket,
          -- which matches the 5-minute liveness convention used by
          -- v_stats_nodes and /api/v1/fleet/status.
          ON nm.collected_at <= b.bucket_end
         AND nm.collected_at > b.bucket_end - INTERVAL '10 minutes'
        WHERE nm.collected_at <= $2::timestamptz
          AND nm.collected_at > $1::timestamptz - INTERVAL '10 minutes'
          ${nodeFilter}
        ORDER BY b.bucket_end, nm.node_id, nm.collected_at DESC
      )
      SELECT
        bucket_end,
        COUNT(*) AS total,
        COUNT(*) FILTER (WHERE health_score >= 80) AS online,
        COUNT(*) FILTER (WHERE health_score >= 50 AND health_score < 80) AS degraded,
        COUNT(*) FILTER (WHERE health_score < 50 OR health_score IS NULL) AS offline,
        COALESCE(AVG(health_score), 0)::real AS avg_health,
        COALESCE(AVG(block_height), 0)::bigint AS avg_block_height,
        COALESCE(AVG(peer_count), 0)::real AS avg_peer_count
      FROM latest_per_node
      GROUP BY bucket_end
      ORDER BY bucket_end;
    `;

    const alertsQuery = `
      WITH buckets AS (
        SELECT generate_series(
          $1::timestamptz,
          $2::timestamptz,
          INTERVAL '1 minute' * $${nodeIds?.length ? 4 : 3}
        ) AS bucket_end
      )
      SELECT
        b.bucket_end,
        COUNT(a.id) AS alert_count
      FROM buckets b
      LEFT JOIN skynet.alerts a
        ON a.created_at <= b.bucket_end
        AND a.created_at > b.bucket_end - INTERVAL '1 minute' * $${nodeIds?.length ? 4 : 3}
        ${nodeFilterAlerts}
      GROUP BY b.bucket_end
      ORDER BY b.bucket_end;
    `;

    const incidentsQuery = `
      WITH buckets AS (
        SELECT generate_series(
          $1::timestamptz,
          $2::timestamptz,
          INTERVAL '1 minute' * $${nodeIds?.length ? 4 : 3}
        ) AS bucket_end
      )
      SELECT
        b.bucket_end,
        COUNT(i.id) AS incident_count
      FROM buckets b
      LEFT JOIN skynet.incidents i
        ON i.detected_at <= b.bucket_end
        AND i.detected_at > b.bucket_end - INTERVAL '1 minute' * $${nodeIds?.length ? 4 : 3}
        ${nodeFilterIncidents}
      GROUP BY b.bucket_end
      ORDER BY b.bucket_end;
    `;

    const commandsQuery = `
      WITH buckets AS (
        SELECT generate_series(
          $1::timestamptz,
          $2::timestamptz,
          INTERVAL '1 minute' * $${nodeIds?.length ? 4 : 3}
        ) AS bucket_end
      )
      SELECT
        b.bucket_end,
        COUNT(cq.id) AS command_count
      FROM buckets b
      LEFT JOIN skynet.command_queue cq
        ON cq.created_at <= b.bucket_end
        AND cq.created_at > b.bucket_end - INTERVAL '1 minute' * $${nodeIds?.length ? 4 : 3}
        ${nodeFilterCommands}
      GROUP BY b.bucket_end
      ORDER BY b.bucket_end;
    `;

    const [metricsResult, alertsResult, incidentsResult, commandsResult] = await Promise.all([
      query(metricsQuery, metricsParams),
      query(alertsQuery, eventParams),
      query(incidentsQuery, eventParams),
      query(commandsQuery, eventParams),
    ]);

    const metricsByBucket = new Map(
      metricsResult.rows.map((r) => [
        new Date(r.bucket_end).toISOString(),
        {
          total: Number(r.total),
          online: Number(r.online),
          degraded: Number(r.degraded),
          offline: Number(r.offline),
          avgHealth: Math.round(Number(r.avg_health)),
          avgBlockHeight: Number(r.avg_block_height),
          avgPeerCount: Math.round(Number(r.avg_peer_count) * 10) / 10,
        },
      ])
    );

    const alertsByBucket = new Map(
      alertsResult.rows.map((r) => [new Date(r.bucket_end).toISOString(), Number(r.alert_count)])
    );
    const incidentsByBucket = new Map(
      incidentsResult.rows.map((r) => [new Date(r.bucket_end).toISOString(), Number(r.incident_count)])
    );
    const commandsByBucket = new Map(
      commandsResult.rows.map((r) => [new Date(r.bucket_end).toISOString(), Number(r.command_count)])
    );

    const buckets: FleetHistoryResponse['buckets'] = [];
    for (const [iso, m] of metricsByBucket) {
      buckets.push({
        timestamp: iso,
        nodes: {
          total: m.total,
          online: m.online,
          degraded: m.degraded,
          offline: m.offline,
        },
        avgHealth: m.avgHealth,
        avgBlockHeight: m.avgBlockHeight,
        avgPeerCount: m.avgPeerCount,
        alerts: alertsByBucket.get(iso) || 0,
        incidents: incidentsByBucket.get(iso) || 0,
        commands: commandsByBucket.get(iso) || 0,
      });
    }

    const response: FleetHistoryResponse = {
      start: start.toISOString(),
      end: end.toISOString(),
      granularityMinutes,
      buckets,
    };

    return NextResponse.json(response);
  } catch (error: any) {
    console.error('Error fetching fleet history:', error);
    return NextResponse.json(
      { error: 'Failed to fetch fleet history', detail: error.message },
      { status: 500 }
    );
  }
}
