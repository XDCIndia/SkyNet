import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest } from '@/lib/auth';
import { FLEET_NODES_SQL, FLEET_STATS_SQL } from '@/lib/db/queries/node-metrics';

// GET /api/fleet - Get fleet overview
export async function GET(request: NextRequest) {
  try {
    // #536: optional auth — anonymous callers must not receive `host`
    // (operator-only field class stripped everywhere else in #486/#511).
    const auth = await authenticateRequest(request);
    const isAuthenticated = auth.valid;
    // Get fleet status with latest metrics
    const nodesResult = await query(FLEET_NODES_SQL);

    // Get fleet-wide stats
    const statsResult = await query(FLEET_STATS_SQL);

    // Get active incidents count
    const incidentsResult = await query(`
      SELECT 
        COUNT(*) FILTER (WHERE status = 'active') as active_count,
        COUNT(*) FILTER (WHERE status = 'active' AND severity = 'critical') as critical_count,
        COUNT(*) FILTER (WHERE status = 'active' AND severity = 'warning') as warning_count
      FROM skynet.incidents
    `);

    const stats = statsResult.rows[0];
    const incidents = incidentsResult.rows[0];

    // Calculate health score
    const healthScore = stats.total_nodes > 0 
      ? Math.round((parseInt(stats.healthy_nodes) / parseInt(stats.total_nodes)) * 100)
      : 0;

    return NextResponse.json({
      nodes: isAuthenticated
        ? nodesResult.rows
        : nodesResult.rows.map(({ host, ...pub }) => pub),
      stats: {
        totalNodes: parseInt(stats.total_nodes),
        healthyNodes: parseInt(stats.healthy_nodes),
        degradedNodes: parseInt(stats.degraded_nodes),
        offlineNodes: parseInt(stats.offline_nodes),
        maxBlockHeight: parseInt(stats.max_block_height),
        avgPeers: parseInt(stats.avg_peers),
        avgSync: parseFloat(stats.avg_sync),
        healthScore,
      },
      incidents: {
        active: parseInt(incidents.active_count),
        critical: parseInt(incidents.critical_count),
        warning: parseInt(incidents.warning_count),
      },
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error('Error fetching fleet:', error);
    return NextResponse.json(
      { error: 'Failed to fetch fleet data' },
      { status: 500 }
    );
  }
}
