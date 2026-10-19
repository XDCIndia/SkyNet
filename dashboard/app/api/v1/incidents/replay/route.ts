import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, isDashboardReadRequest, unauthorizedResponse } from '@/lib/auth';

export const dynamic = 'force-dynamic';

/**
 * GET /api/incidents/replay?timestamp=ISO&nodeIds=...
 * Reconstruct fleet state at a specific point in time.
 */
export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return unauthorizedResponse(auth.error);
      }
    }

    const { searchParams } = new URL(request.url);
    const timestampParam = searchParams.get('timestamp');
    const nodeIdsParam = searchParams.get('nodeIds');

    if (!timestampParam) {
      return NextResponse.json(
        { error: 'Missing required parameter: timestamp' },
        { status: 400 }
      );
    }

    const timestamp = new Date(timestampParam);
    if (isNaN(timestamp.getTime())) {
      return NextResponse.json(
        { error: 'Invalid timestamp format' },
        { status: 400 }
      );
    }

    let nodeIds: string[] | null = null;
    if (nodeIdsParam) {
      nodeIds = nodeIdsParam.split(',').filter(Boolean);
    }

    // 1. Node state at timestamp (latest metric per node where collected_at <= timestamp)
    const nodeFilter = nodeIds?.length
      ? `WHERE n.id = ANY($2::uuid[])`
      : '';
    const nodeQuery = `
      SELECT DISTINCT ON (n.id)
        n.id AS node_id,
        n.name,
        n.role,
        n.location_lat,
        n.location_lng,
        n.location_country,
        n.location_city,
        nm.block_height,
        nm.peer_count,
        nm.is_syncing,
        nm.sync_percent,
        nm.health_score,
        nm.cpu_percent,
        nm.memory_percent,
        nm.disk_percent,
        nm.client_version,
        nm.client_type,
        nm.collected_at
      FROM skynet.nodes n
      LEFT JOIN skynet.node_metrics nm
        ON nm.node_id = n.id AND nm.collected_at <= $1
      ${nodeFilter}
      ORDER BY n.id, nm.collected_at DESC NULLS LAST
    `;
    const nodeParams = nodeIds?.length ? [timestamp, nodeIds] : [timestamp];
    const nodesResult = await query(nodeQuery, nodeParams);

    // 2. Alerts active around timestamp
    const alertFilter = nodeIds?.length
      ? `AND (a.node_id = ANY($2::uuid[]) OR a.node_id IS NULL)`
      : '';
    const alertsQuery = `
      SELECT
        a.id,
        a.node_id,
        a.node_name,
        a.severity,
        a.title,
        a.message,
        a.status,
        a.triggered_at,
        a.resolved_at,
        a.created_at
      FROM skynet.alerts a
      WHERE a.created_at <= $1
        AND (a.resolved_at IS NULL OR a.resolved_at >= $1)
        ${alertFilter}
      ORDER BY a.created_at DESC
      LIMIT 200
    `;
    const alertParams = nodeIds?.length ? [timestamp, nodeIds] : [timestamp];
    const alertsResult = await query(alertsQuery, alertParams);

    // 3. Incidents active around timestamp
    const incidentFilter = nodeIds?.length
      ? `AND (i.node_id = ANY($2::uuid[]) OR i.node_id IS NULL)`
      : '';
    const incidentsQuery = `
      SELECT
        i.id,
        i.node_id,
        i.type,
        i.severity,
        i.title,
        i.description,
        i.status,
        i.detected_at,
        i.resolved_at,
        i.context
      FROM skynet.incidents i
      WHERE i.detected_at <= $1
        AND (i.resolved_at IS NULL OR i.resolved_at >= $1)
        ${incidentFilter}
      ORDER BY i.detected_at DESC
      LIMIT 200
    `;
    const incidentParams = nodeIds?.length ? [timestamp, nodeIds] : [timestamp];
    const incidentsResult = await query(incidentsQuery, incidentParams);

    // 4. Commands executed around timestamp (±5 minutes)
    const commandFilter = nodeIds?.length
      ? `AND cq.node_id = ANY($3::uuid[])`
      : '';
    const commandsQuery = `
      SELECT
        cq.id,
        cq.node_id,
        n.name AS node_name,
        cq.command,
        cq.params,
        cq.status,
        cq.created_at,
        cq.completed_at,
        cq.error_message
      FROM skynet.command_queue cq
      JOIN skynet.nodes n ON n.id = cq.node_id
      WHERE cq.created_at BETWEEN ($1::timestamptz - INTERVAL '5 minutes') AND ($2::timestamptz + INTERVAL '5 minutes')
        AND cq.status IN ('completed', 'failed', 'sent')
        ${commandFilter}
      ORDER BY cq.created_at DESC
      LIMIT 200
    `;
    const commandParams = nodeIds?.length
      ? [timestamp, timestamp, nodeIds]
      : [timestamp, timestamp];
    const commandsResult = await query(commandsQuery, commandParams);

    return NextResponse.json({
      timestamp: timestamp.toISOString(),
      requestedNodeIds: nodeIds,
      totalNodes: nodesResult.rowCount,
      nodes: nodesResult.rows.map((n) => ({
        nodeId: n.node_id,
        name: n.name,
        role: n.role,
        location: {
          lat: n.location_lat,
          lng: n.location_lng,
          country: n.location_country,
          city: n.location_city,
        },
        collectedAt: n.collected_at,
        blockHeight: n.block_height,
        peerCount: n.peer_count,
        isSyncing: n.is_syncing,
        syncPercent: n.sync_percent,
        healthScore: n.health_score,
        cpuPercent: n.cpu_percent,
        memoryPercent: n.memory_percent,
        diskPercent: n.disk_percent,
        clientVersion: n.client_version,
        clientType: n.client_type,
      })),
      alerts: alertsResult.rows.map((a) => ({
        id: a.id,
        nodeId: a.node_id,
        nodeName: a.node_name,
        severity: a.severity,
        title: a.title,
        message: a.message,
        status: a.status,
        triggeredAt: a.triggered_at,
        resolvedAt: a.resolved_at,
        createdAt: a.created_at,
      })),
      incidents: incidentsResult.rows.map((i) => ({
        id: i.id,
        nodeId: i.node_id,
        type: i.type,
        severity: i.severity,
        title: i.title,
        description: i.description,
        status: i.status,
        detectedAt: i.detected_at,
        resolvedAt: i.resolved_at,
        context: i.context,
      })),
      commands: commandsResult.rows.map((c) => ({
        id: c.id,
        nodeId: c.node_id,
        nodeName: c.node_name,
        command: c.command,
        params: c.params,
        status: c.status,
        createdAt: c.created_at,
        completedAt: c.completed_at,
        errorMessage: c.error_message,
      })),
    });
  } catch (error: any) {
    console.error('Error replaying incident snapshot:', error);
    return NextResponse.json(
      { error: 'Failed to replay snapshot', detail: error.message },
      { status: 500 }
    );
  }
}
