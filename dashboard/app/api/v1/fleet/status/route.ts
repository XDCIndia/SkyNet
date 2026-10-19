import { V1_FLEET_STATUS_COUNTS_SQL } from '@/lib/db/queries/node-metrics';
import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { withErrorHandling } from '@/lib/errors';
import { withCacheMem, CACHE_TTLS, generateCacheKey } from '@/lib/cache';
import { authenticateRequest } from '@/lib/auth';
import { getChainConfig } from '@/lib/chains';
import { chainSpecificRpcUrl } from '@/lib/rpc';
import { countNodesBySource } from '@/lib/node-source';
import { z } from 'zod';

// Parse OS info from client_version string
function parseOsFromVersion(clientVersion: string | null): string {
  if (!clientVersion) return 'unknown';
  const match = clientVersion.match(/\/(linux|darwin|windows)-/i);
  return match ? match[1]!.toLowerCase() : 'unknown';
}

function parseArchFromVersion(clientVersion: string | null): string {
  if (!clientVersion) return '';
  const match = clientVersion.match(/\/(?:linux|darwin|windows)-(amd64|arm64|x64|x86|386|armv7)/i);
  return match ? match[1]!.toLowerCase() : '';
}

// Build os_info from DB fields or parse from client_version
function parseOsInfo(n: any): { type: string; release: string; arch: string; kernel: string } {
  const cv = n.client_version || '';
  return {
    type: n.os_type || parseOsFromVersion(cv) || 'unknown',
    release: n.os_release || '',
    arch: n.os_arch || parseArchFromVersion(cv) || '',
    kernel: n.kernel_version || '',
  };
}

// Query params schema
const FleetStatusQuerySchema = z.object({
  includeMetrics: z.coerce.boolean().default(true),
});

/**
 * GET /api/v1/fleet/status
 * Get overall fleet health and status summary
 */
async function getHandler(request: NextRequest) {
  // Optional auth (#511): anonymous callers get operator-only fields stripped
  // AFTER the cache read, on a per-request copy (never mutate the cached object).
  const auth = await authenticateRequest(request);
  const isAuthenticated = auth.valid;

  const { searchParams } = new URL(request.url);
  
  const params = FleetStatusQuerySchema.parse({
    includeMetrics: searchParams.get('includeMetrics'),
  });

  const cacheKey = generateCacheKey('fleet', 'status', params);
  
  // 5 s TTL — withCacheMem dedupes in-flight requests (no stampede)
  const FLEET_TTL_MS = (CACHE_TTLS.fleet ?? 5) * 1000;
  const data = await withCacheMem(cacheKey, FLEET_TTL_MS, async () => {
    // Get latest health snapshot
    const healthRows = await queryAll(`
      SELECT * FROM skynet.network_health
      ORDER BY collected_at DESC
      LIMIT 1
    `);
    const health = healthRows[0];

    // Get node counts by status
    const nodeStatusRows = await queryAll(V1_FLEET_STATUS_COUNTS_SQL());

    // Count by status
    const statusCounts = {
      healthy: 0,
      degraded: 0,
      syncing: 0,
      offline: 0,
    };

    for (const node of nodeStatusRows) {
      statusCounts[node.status as keyof typeof statusCounts]++;
    }

    // Get active incidents count
    const incidentRows = await queryAll(`
      SELECT severity, COUNT(*) as count
      FROM skynet.incidents
      WHERE status = 'active'
      GROUP BY severity
    `);

    const incidents = {
      critical: 0,
      warning: 0,
      info: 0,
      total: 0,
    };

    for (const row of incidentRows) {
      incidents[row.severity as keyof typeof incidents] = parseInt(row.count);
      incidents.total += parseInt(row.count);
    }

    // Calculate health score
    const totalNodes = nodeStatusRows.length || 1;
    const healthScore = Math.round(
      ((statusCounts.healthy * 100) +
       (statusCounts.syncing * 90) +
       (statusCounts.degraded * 40) +
       (statusCounts.offline * 0)) / totalNodes
    );

    // Mask sensitive values: show first 2 and last 2 chars
    const mask = (val: string | null) => {
      if (!val) return null;
      if (val.length <= 4) return '*'.repeat(val.length);
      return val.slice(0, 2) + '*'.repeat(val.length - 4) + val.slice(-2);
    };

    // Fetch actual chain tip per live chain id (#826: was mainnet/apothem
    // only — every other chain (5151, 34093, ... ~89% of this fleet) fell
    // through to the 'mainnet' bucket below and had its sync% computed
    // against XDC MAINNET's height, which is wrong for any chain that isn't
    // mainnet). Known public endpoints stay as curated extra failover for
    // the two long-established networks; every OTHER live chain id still
    // gets a probe ONLY if it has its own configured endpoint; otherwise its
    // height comes from the per-chain fleet max below. Never from another
    // chain's RPC — see chainSpecificRpcUrl() in lib/rpc.ts.
    const KNOWN_PUBLIC_RPC_FALLBACKS: Record<number, string[]> = {
      50: [
        'https://rpc.xdc.network',        // XDC Official - Primary
        'https://rpc.xdc.org',            // XDC Org - Backup
        'https://rpc.openscan.ai/50',      // OpenScan - Fallback
      ],
      51: [
        'https://rpc.apothem.network',     // XDC Apothem - Primary
        'https://rpc.openscan.ai/51',      // OpenScan - Fallback
        'https://erpc.apothem.network',    // XinFin Extended - Fallback
      ],
    };

    // Only endpoints that authoritatively speak for THIS chain. chainSpecificRpcUrl()
    // returns null rather than falling back to env.RPC_URL (mainnet) the way
    // rpcUrlForChain() does — asking mainnet for chain 5151's height returned
    // ~105.4M and reported its nodes 0.27% synced when they were at the head.
    // An empty list here means "no authoritative source": the per-chain fleet
    // max below is then used, which is correct and never cross-chain.
    function rpcCandidatesForChain(chainId: number): string[] {
      const configured = chainSpecificRpcUrl(chainId);
      const known = KNOWN_PUBLIC_RPC_FALLBACKS[chainId] ?? [];
      return [...new Set([configured, ...known].filter(Boolean))] as string[];
    }

    const liveChainIds = Array.from(
      new Set(
        nodeStatusRows
          .map((n: any) => Number(n.chain_id))
          .filter((id: number) => Number.isInteger(id) && id > 0)
      )
    );

    const networkHeights: Record<number, number> = {};
    for (const chainId of liveChainIds) {
      for (const rpc of rpcCandidatesForChain(chainId)) {
        try {
          const resp = await fetch(rpc, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', method: 'eth_blockNumber', id: 1 }),
            signal: AbortSignal.timeout(3000),
          });
          const json = await resp.json();
          if (json.result) {
            networkHeights[chainId] = parseInt(json.result, 16);
            break; // Got it, skip fallback RPC
          }
        } catch { /* try next RPC */ }
      }
    }

    // Fallback: use fleet max per chain id if the RPC probe failed —
    // correctly scoped per chain, never a cross-chain 'mainnet' default.
    const fleetMaxByChain: Record<number, number> = {};
    for (const n of nodeStatusRows) {
      const chainId = Number(n.chain_id) || 0;
      if (!chainId) continue;
      const block = Number(n.block_height) || 0;
      fleetMaxByChain[chainId] = Math.max(fleetMaxByChain[chainId] || 0, block);
    }

    // Use RPC height if available, otherwise fleet max for that chain.
    const getChainHeight = (chainId: number): number => {
      return networkHeights[chainId] || fleetMaxByChain[chainId] || 1;
    };

    // Legacy: fleet-wide max for backward compat
    const maxBlock = Math.max(...nodeStatusRows.map((n: any) => Number(n.block_height) || 0), 1);

    // Build node list for frontend
    const nodeList = nodeStatusRows.map((n: any) => {
      const nodeBlock = Number(n.block_height) || 0;
      const chainId = Number(n.chain_id) || null;
      const netHeight = chainId != null ? getChainHeight(chainId) : maxBlock;
      const accurateSync = netHeight > 0
        ? Math.min(100, Math.round((nodeBlock / netHeight) * 10000) / 100)
        : n.sync_percent ?? 0;
      return {
      id: n.id,
      name: n.name,
      host: n.host,
      role: n.role,
      isActive: n.is_active,
      createdAt: n.created_at,
      status: n.status,
      blockHeight: nodeBlock,
      peakBlock: Number(n.peak_block_height) || 0,
      networkHeight: netHeight,
      syncPercent: accurateSync,
      peerCount: n.peer_count ?? 0,
      // Refs #852/#837/#814: host-resource metrics come from the SkyNet
      // agent, not the ethstats protocol — preserved as null (never
      // coerced to 0) so the UI can tell "no agent to report this"
      // (peer) apart from "agent hasn't reported yet" (managed, no data)
      // apart from a genuine 0. See lib/node-source.ts's
      // presentAgentOnlyMetric().
      cpuPercent: n.cpu_percent === null || n.cpu_percent === undefined ? null : Number(n.cpu_percent),
      memoryPercent: n.memory_percent === null || n.memory_percent === undefined ? null : Number(n.memory_percent),
      diskPercent: n.disk_percent === null || n.disk_percent === undefined ? null : Number(n.disk_percent),
      hasApiKey: Boolean(n.has_api_key),
      lastSeen: n.collected_at || n.created_at,
      email: mask(n.email),
      telegram: mask(n.telegram),
      // Network info
      ipv4: n.ipv4 || null,
      ipv6: n.ipv6 || null,
      // New fields
      clientType: n.client_type || 'unknown',
      nodeType: n.node_type || 'fullnode',
      // #826: fall back to the chain registry's network key (e.g.
      // 'chain-34093') instead of lying that an unrecognised chain is
      // 'mainnet' — only used when the DB row itself has no network string.
      network: n.network || (chainId != null ? getChainConfig(chainId).network : 'mainnet'),
      chainId,
      syncMode: n.sync_mode || 'full',
      chainDataSize: Number(n.chain_data_size) || 0,
      databaseSize: Number(n.database_size) || 0,
      storageType: n.storage_type || null,
      // Agent-only (host-level IOPS) — same null-preservation as cpu/memory/disk above.
      iopsEstimate: n.iops_estimate === null || n.iops_estimate === undefined ? null : Number(n.iops_estimate),
      clientVersion: n.client_version || 'Unknown',
      dockerImage: n.docker_image || null,
      os_info: parseOsInfo(n),
      stallHours: Number(n.stall_hours) || 0,
      stalledAtBlock: Number(n.stalled_at_block) || 0,
      healthScore: Number(n.health_score) || 0,
      // Block diff tracking
      prevBlock: Number(n.prev_block_height) || 0,
      blockDiff: Number(n.block_diff) || 0,
    };});

    return {
      healthScore,
      totalNodes,
      nodes: nodeList,
      nodeCounts: statusCounts,
      // Refs #852/#837/#814: totalNodes/nodeCounts above count BOTH
      // populations together (unchanged semantics — not a breaking change
      // for existing consumers). This additive field is how a page can
      // tell a reader that "totalNodes" isn't one uniform, fully-
      // instrumented fleet. See lib/node-source.ts.
      nodeSourceCounts: countNodesBySource(nodeList.map((n) => ({ hasApiKey: n.hasApiKey }))),
      incidents,
      avgBlockHeight: health?.avg_block_height || 0,
      maxBlockHeight: health?.max_block_height || 0,
      nakamotoCoefficient: health?.nakamoto_coefficient || 0,
      avgSyncPercent: health?.avg_sync_percent || 0,
      avgRpcLatencyMs: health?.avg_rpc_latency_ms || 0,
      // Back-compat shape for existing consumers (app/page.tsx,
      // ComparisonPanel.tsx) — kept name-keyed and limited to the two
      // favourite networks they display.
      networkHeights: {
        mainnet: getChainHeight(50) || 0,
        apothem: getChainHeight(51) || 0,
      },
      // #826: every live chain's height, keyed by chain id (string, for
      // JSON key safety) — not just mainnet/apothem. New UI should read
      // this instead of the name-keyed field above.
      chainHeights: Object.fromEntries(
        liveChainIds.map((id) => [String(id), getChainHeight(id)])
      ),
      lastUpdated: health?.collected_at || new Date().toISOString(),
    };
  });

  // SECURITY (#511): strip operator-only fields for anonymous callers on a
  // per-request copy — the cached `data` object must stay complete.
  const responseData = isAuthenticated
    ? data
    : {
        ...data,
        nodes: (data.nodes ?? []).map((n: any) => ({
          ...n,
          host: null,
          ipv4: null,
          ipv6: null,
          dockerImage: null,
          os_info: n.os_info
            ? { type: n.os_info.type, release: '', arch: n.os_info.arch, kernel: '' }
            : n.os_info,
        })),
      };

  return NextResponse.json({
    success: true,
    data: responseData,
  });
}

export const GET = withErrorHandling(getHandler);
