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

    const nodeFilterAlerts = nodeIds?.length ? 'AND (a.node_id = ANY($3::uuid[]) OR a.node_id IS NULL)' : '';
    const nodeFilterIncidents = nodeIds?.length ? 'AND (i.node_id = ANY($3::uuid[]) OR i.node_id IS NULL)' : '';
    const nodeFilterCommands = nodeIds?.length ? 'AND cq.node_id = ANY($3::uuid[])' : '';

    const metricsParams = nodeIds?.length
      ? [start, end, nodeIds, granularityMinutes]
      : [start, end, granularityMinutes];
    const eventParams = nodeIds?.length
      ? [start, end, nodeIds, granularityMinutes]
      : [start, end, granularityMinutes];

    // #803: this used to be a `DISTINCT ON (b.bucket_end, nm.node_id)` fed by a
    // JOIN against node_metrics bounded only by a 10-minute lookback (the fix
    // from the prior attempt at this issue). That bound stops the join from
    // scanning the whole table, but the join is still *time-driven*: for each
    // bucket it does an Index Scan on the time-only idx_metrics_collected_at
    // across every node, producing ~1.9M interim rows that then have to be
    // sorted by (bucket_end, node_id, collected_at DESC) to compute the
    // DISTINCT ON — that sort is what spills 79-104MB to disk (verified via
    // EXPLAIN (ANALYZE, BUFFERS), see PR description). The composite index
    // idx_metrics_node_time (node_id, collected_at DESC) can serve "latest
    // sample for this node in this window" directly, but only if the query is
    // *node-driven*: a LATERAL join, one probe per (bucket, node), each an
    // index scan bounded by node_id equality + the same time window. That
    // needs no sort at all — verified via EXPLAIN to produce no Sort node.
    // A node with no sample inside the lookback is treated as absent for that
    // bucket (LATERAL, not LEFT LATERAL, so a miss drops the row — same
    // semantics as the old inner JOIN), matching the 5-minute liveness
    // convention used by v_stats_nodes and /api/v1/fleet/status.
    const metricsQuery = `
      WITH buckets AS (
        SELECT generate_series(
          $1::timestamptz,
          $2::timestamptz,
          INTERVAL '1 minute' * $${nodeIds?.length ? 4 : 3}
        ) AS bucket_end
      ),
      candidate_nodes AS (
        SELECT id AS node_id
        FROM skynet.nodes
        ${nodeIds?.length ? 'WHERE id = ANY($3::uuid[])' : ''}
      ),
      latest_per_node AS (
        SELECT
          b.bucket_end,
          n.node_id,
          nm.health_score,
          nm.block_height,
          nm.peer_count
        FROM buckets b
        CROSS JOIN candidate_nodes n
        JOIN LATERAL (
          SELECT health_score, block_height, peer_count
          FROM skynet.node_metrics
          WHERE node_id = n.node_id
            AND collected_at <= b.bucket_end
            AND collected_at > b.bucket_end - INTERVAL '10 minutes'
          ORDER BY collected_at DESC
          LIMIT 1
        ) nm ON true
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
