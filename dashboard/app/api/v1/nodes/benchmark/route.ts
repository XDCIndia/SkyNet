import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { withErrorHandling } from '@/lib/errors';
import { HOST_TELEMETRY_SQL } from '@/lib/node-metrics-stream';

function calculateBenchmarkScore(n: any): number {
  const sync = (n.sync_percent ?? 100);
  const peerScore = Math.min((n.peer_count ?? 0) / 25, 1) * 100;
  const cpu = Math.max(0, 100 - (n.cpu_percent ?? 0));
  const memory = Math.max(0, 100 - (n.memory_percent ?? 0));
  const disk = Math.max(0, 100 - (n.disk_percent ?? 0));
  return Math.round(sync * 0.4 + peerScore * 0.2 + cpu * 0.15 + memory * 0.15 + disk * 0.1);
}

function parseStatus(n: any): string {
  if (!n.collected_at || new Date(n.collected_at) < new Date(Date.now() - 2 * 60 * 1000)) return 'offline';
  if (n.is_syncing || (n.sync_percent ?? 100) < 100) return 'syncing';
  if ((n.peer_count ?? 0) < 3 || (n.cpu_percent ?? 0) > 90 || (n.disk_percent ?? 0) > 90) return 'degraded';
  return 'healthy';
}

async function getHandler(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const network = searchParams.get('network') || 'all';
  const role = searchParams.get('role') || 'all';

  const rows = await queryAll(`
    WITH latest_chain AS (
      -- #886: chain-progress fields are written by BOTH node_metrics streams
      -- (ethstats per-block events + collector/agent host telemetry) and
      -- both correctly describe the node's current state.
      SELECT DISTINCT ON (node_id)
        node_id,
        block_height,
        sync_percent,
        peer_count,
        is_syncing,
        rpc_latency_ms,
        client_version,
        collected_at
      FROM skynet.node_metrics
      WHERE collected_at > NOW() - INTERVAL '5 minutes'
      ORDER BY node_id, collected_at DESC
    ),
    latest_host AS (
      -- #886: cpu/memory/disk exist ONLY on the host-telemetry stream —
      -- ethstats never sets them. See lib/node-metrics-stream.ts.
      SELECT DISTINCT ON (node_id)
        node_id,
        cpu_percent,
        memory_percent,
        disk_percent
      FROM skynet.node_metrics
      WHERE collected_at > NOW() - INTERVAL '5 minutes'
        AND ${HOST_TELEMETRY_SQL}
      ORDER BY node_id, collected_at DESC
    ),
    prev_metrics AS (
      SELECT DISTINCT ON (node_id)
        node_id,
        block_height as prev_block_height
      FROM skynet.node_metrics
      WHERE collected_at > NOW() - INTERVAL '10 minutes'
        AND collected_at < NOW() - INTERVAL '5 minutes'
      ORDER BY node_id, collected_at DESC
    )
    SELECT
      n.id,
      n.name,
      n.host,
      n.role,
      n.network,
      n.node_type,
      n.client_type,
      n.sync_percent AS node_sync_percent,
      m.block_height,
      m.sync_percent AS metric_sync_percent,
      m.peer_count,
      m.is_syncing,
      h.cpu_percent,
      h.memory_percent,
      h.disk_percent,
      m.rpc_latency_ms,
      m.client_version,
      m.collected_at,
      pm.prev_block_height
    FROM skynet.nodes n
    LEFT JOIN latest_chain m ON n.id = m.node_id
    LEFT JOIN latest_host h ON n.id = h.node_id
    LEFT JOIN prev_metrics pm ON n.id = pm.node_id
    WHERE n.is_active = true
      AND ($1::text = 'all' OR n.network = $1)
      AND ($2::text = 'all' OR n.role = $2)
    ORDER BY n.name
  `, [network, role]);

  const nodes = rows.map((n) => {
    const syncPercent = Number(
      n.metric_sync_percent ?? n.node_sync_percent ?? (n.is_syncing ? 78 : 100)
    );
    const enriched = { ...n, sync_percent: syncPercent };
    const status = parseStatus(enriched);
    const score = calculateBenchmarkScore(enriched);
    const blockDiff = n.block_height && n.prev_block_height
      ? Number(n.block_height) - Number(n.prev_block_height)
      : 0;

    return {
      id: n.id,
      name: n.name,
      host: n.host,
      role: n.role,
      network: n.network,
      nodeType: n.node_type,
      clientType: n.client_type,
      clientVersion: n.client_version,
      blockHeight: Number(n.block_height ?? 0),
      syncPercent,
      peerCount: Number(n.peer_count ?? 0),
      cpuPercent: Number(n.cpu_percent ?? 0),
      memoryPercent: Number(n.memory_percent ?? 0),
      diskPercent: Number(n.disk_percent ?? 0),
      rpcLatencyMs: Number(n.rpc_latency_ms ?? 0),
      collectedAt: n.collected_at,
      status,
      score,
      blockDiff,
    };
  });

  const ranked = [...nodes].sort((a, b) => b.score - a.score);

  const stats = {
    total: nodes.length,
    healthy: nodes.filter((n) => n.status === 'healthy').length,
    syncing: nodes.filter((n) => n.status === 'syncing').length,
    degraded: nodes.filter((n) => n.status === 'degraded').length,
    offline: nodes.filter((n) => n.status === 'offline').length,
    avgScore: nodes.length
      ? Math.round(nodes.reduce((s, n) => s + n.score, 0) / nodes.length)
      : 0,
    topNode: ranked[0]?.name || null,
  };

  return NextResponse.json({
    success: true,
    data: {
      nodes: ranked,
      stats,
      filters: {
        networks: [...new Set(rows.map((n) => n.network).filter(Boolean))],
        roles: [...new Set(rows.map((n) => n.role).filter(Boolean))],
      },
    },
  });
}

export const GET = withErrorHandling(getHandler);
