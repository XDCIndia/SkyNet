import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { withErrorHandling } from '@/lib/errors';
import { V2_BENCHMARK_SQL } from '@/lib/db/queries/node-metrics';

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

  const rows = await queryAll(V2_BENCHMARK_SQL, [network, role]);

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
