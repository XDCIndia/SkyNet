import { V1_NODE_STATUS_CLIENT_HEIGHT_FALLBACK_SQL, V1_NODE_STATUS_CLIENT_HEIGHT_SQL, V1_NODE_STATUS_HISTORY_SQL, V1_NODE_STATUS_LATEST_SQL } from '@/lib/db/queries/node-metrics';
import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest, notFoundResponse } from '@/lib/auth';
import { computeSyncRate, type MetricSample } from '@/lib/sync-rate';
import { getChainConfig } from '@/lib/chains';
import { chainSpecificRpcUrl } from '@/lib/rpc';
import { getCurrentEpoch } from '@/lib/consensus-epoch';

// Curated extra failover for the two long-established public networks.
const KNOWN_PUBLIC_RPC_FALLBACKS: Record<number, string[]> = {
  50: ['https://rpc.xdc.network', 'https://rpc.xdc.org', 'https://rpc.openscan.ai/50'],
  51: ['https://rpc.apothem.network', 'https://rpc.openscan.ai/51'],
};

// Only endpoints that authoritatively speak for THIS chain. Deliberately
// chainSpecificRpcUrl(), not rpcUrlForChain(): the latter falls back to
// env.RPC_URL (XDC mainnet) for any chain without its own rpcEnvKey, which is
// every chain except 50 and 51. Probing mainnet for chain 5151's tip returned
// ~105.4M against its real head of ~288,984 and reported its nodes 0.27%
// synced. An empty list means "no authoritative source", and the caller falls
// back to a height scoped to the same chain.
function rpcCandidatesForChain(chainId: number): string[] {
  const configured = chainSpecificRpcUrl(chainId);
  const known = KNOWN_PUBLIC_RPC_FALLBACKS[chainId] ?? [];
  return [...new Set([configured, ...known].filter(Boolean))] as string[];
}

// UUID regex validator per RFC 4122
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GET /api/v1/nodes/[id]/status
 * Node status for CLI tools
 * Called by `xdc status` command
 * Returns full node status from DB
 * Auth: Bearer API key
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // Authenticate request (optional for dashboard GET)
    const isAnon = isDashboardReadRequest(request);
    let auth: { valid: boolean; nodeId?: string; permissions?: string[]; error?: string } = { valid: true };
    if (!isAnon) {
      auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const { id } = await params;

    // Validate node ID — reject undefined or non-UUID strings early
    if (!id || id === 'undefined' || !UUID_REGEX.test(id)) {
      return NextResponse.json(
        { error: 'invalid node id' },
        { status: 400 }
      );
    }

    // Verify node ownership (if using node-specific key)
    if (auth.nodeId && auth.nodeId !== id) {
      return NextResponse.json(
        { error: 'API key does not have access to this node', code: 'FORBIDDEN' },
        { status: 403 }
      );
    }

    // Get node info with new fields
    const nodeResult = await query(
      `SELECT
        id, name, host, role, is_active, created_at, updated_at,
        location_city, location_country, location_lat, location_lng,
        tags, ipv4, ipv6, os_info, client_type, node_type, sync_mode, network,
        chain_id,
        docker_image, startup_params, state_scheme,
        db_engine, db_total_size, db_chaindata_size, db_ancient_size,
        -- Refs #852/#837/#814: agent-managed iff this node has an
        -- skynet.api_keys row (see lib/node-source.ts). api_keys is a
        -- handful of rows fleet-wide; qualifying via the schema-qualified
        -- table name (rather than an alias) avoids the subquery's own id
        -- column (api_keys has one) shadowing the outer node id.
        EXISTS (SELECT 1 FROM skynet.api_keys ak WHERE ak.node_id = skynet.nodes.id) AS has_api_key
       FROM skynet.nodes
       WHERE id = $1`,
      [id]
    );

    if (nodeResult.rows.length === 0) {
      return notFoundResponse('Node');
    }

    const node = nodeResult.rows[0];

    // Get latest metrics with new fields (including sentries for Issue #14)
    const metricsResult = await query(
      V1_NODE_STATUS_LATEST_SQL,
      [id]
    );

    // Get recent incidents
    const incidentsResult = await query(
      `SELECT id, type, severity, title, status, detected_at, resolved_at
       FROM skynet.incidents 
       WHERE node_id = $1 AND status != 'resolved'
       ORDER BY detected_at DESC
       LIMIT 5`,
      [id]
    );

    // Get active peers count
    const peersResult = await query(
      `SELECT COUNT(*) as active_peers
       FROM skynet.peer_snapshots 
       WHERE node_id = $1 
       AND collected_at > NOW() - INTERVAL '5 minutes'`,
      [id]
    );

    // Get pending commands count
    const commandsResult = await query(
      `SELECT COUNT(*) as pending_commands
       FROM skynet.command_queue
       WHERE node_id = $1 AND status = 'pending'`,
      [id]
    );

    // Get recent block-height samples for the sync rate/ETA (Issue #80).
    // Bounded to a 15-minute window (matches lib/sync-rate.ts's lookback) and
    // capped with LIMIT so this stays a cheap index-only lookup against the
    // ~3.5M-row node_metrics table — measured 2-5ms against the live index
    // (node_id, collected_at DESC), see idx_metrics_node_time (#800: this
    // used to cite the now-dropped duplicate idx_node_metrics_node_collected).
    // The cap is generous (not e.g. 30-40) because some ingestion paths report
    // many samples per second rather than the nominal ~30s agent cadence; a
    // small cap would truncate the window to a few seconds of span for those
    // nodes and starve the rate calculation.
    const rateSamplesResult = await query(
      V1_NODE_STATUS_HISTORY_SQL,
      [id]
    );

    const latestMetrics = metricsResult.rows[0] || null;

    // Get network height from public RPCs, then fall back to the fleet max
    // for this node's OWN chain if RPCs fail.
    //
    // #826: chain_id (numeric, from node_metrics or skynet.nodes) is the
    // key — not the 'network' name string, which used to default any
    // unrecognised value to 'mainnet' and query mainnet's RPC/fleet-max for
    // chains that are not mainnet at all. rpcUrlForChain() (lib/rpc.ts) is
    // registry/env-driven (#495) and works for any chain id, known or not.
    const chainId: number | null =
      (latestMetrics?.chain_id != null ? Number(latestMetrics.chain_id) : null) ??
      (node.chain_id != null ? Number(node.chain_id) : null);

    // #835: node_metrics.consensus_epoch is NULL in every row — the Go agent
    // never computes or sends a consensus_epoch value (agent/main.go has no
    // epoch/consensus references at all). skynet.masternode_snapshots is a
    // genuine, populated epoch source (#811's collector), so fall back to
    // the network's current epoch there rather than surface a stale/null
    // value that used to look like a live-but-broken column. Only fetched
    // when the node's own row didn't have one — the common case once a
    // consumer actually starts sending it, and avoids the extra query for
    // routes where node_metrics.consensus_epoch already has a value.
    const networkEpoch = latestMetrics?.consensus_epoch == null ? await getCurrentEpoch() : null;

    let networkHeight = 0;

    if (chainId != null) {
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
            networkHeight = parseInt(json.result, 16);
            break;
          }
        } catch { /* try next RPC */ }
      }
    }

    // Fallback to THIS chain's fleet max if all RPCs failed or the chain id
    // is unknown — never the whole fleet's max across every chain.
    if (networkHeight === 0) {
      const networkHeightResult = chainId != null
        ? await query(
            V1_NODE_STATUS_CLIENT_HEIGHT_SQL,
            [chainId]
          )
        : await query(
            V1_NODE_STATUS_CLIENT_HEIGHT_FALLBACK_SQL
          );
      networkHeight = parseInt(networkHeightResult.rows[0]?.network_height || '0');
    }

    // Recalculate accurate sync percent
    const nodeBlock = parseInt(latestMetrics?.block_height || '0', 10);
    const accurateSyncPercent = networkHeight > 0
      ? Math.min(100, Math.round((nodeBlock / networkHeight) * 10000) / 100)
      : latestMetrics?.sync_percent ?? 0;

    // Sync rate + ETA (Issue #80) — derived from consecutive node_metrics
    // samples, same linear-fit-over-a-window approach as the stall predictor.
    // Both fields come back null (never 0/Infinity) when history is thin or
    // the rate doesn't support a sane ETA; see lib/sync-rate.ts.
    const rateSamples: MetricSample[] = rateSamplesResult.rows.map((row: any) => ({
      collectedAt: new Date(row.collected_at).getTime(),
      blockHeight: row.block_height !== null && row.block_height !== undefined
        ? parseInt(row.block_height, 10)
        : null,
    }));
    const syncInfo = computeSyncRate(rateSamples, nodeBlock, networkHeight);

    return NextResponse.json({
      node: {
        id: node.id,
        name: node.name,
        // SECURITY (#511): operator-only fields nulled for anonymous callers
        host: isAnon ? null : node.host,
        role: node.role,
        isActive: node.is_active,
        createdAt: node.created_at,
        updatedAt: node.updated_at,
        location: node.location_city ? {
          city: node.location_city,
          country: node.location_country,
          lat: node.location_lat,
          lng: node.location_lng,
        } : null,
        tags: node.tags,
        // New fields
        ipv4: isAnon ? null : node.ipv4,
        ipv6: isAnon ? null : node.ipv6,
        os_info: isAnon ? null : node.os_info,
        client_type: node.client_type,
        node_type: node.node_type,
        sync_mode: node.sync_mode,
        security_score: node.security_score,
        security_issues: node.security_issues,
        docker_image: isAnon ? null : node.docker_image,
        startup_params: isAnon ? null : node.startup_params,
        state_scheme: isAnon ? null : node.state_scheme,
        // Refs #852/#837/#814: agent-managed vs ethstats-discovered peer.
        // Not sensitive — exposed to anonymous callers too. See lib/node-source.ts.
        hasApiKey: Boolean(node.has_api_key),
      },
      status: {
        blockHeight: parseInt(latestMetrics?.block_height || '0', 10),
        networkHeight,
        isSyncing: accurateSyncPercent < 99.9,
        syncPercent: accurateSyncPercent,
        syncInfo,
        peerCount: latestMetrics?.peer_count,
        activePeers: parseInt(peersResult.rows[0]?.active_peers || '0'),
        txPoolPending: latestMetrics?.tx_pool_pending,
        txPoolQueued: latestMetrics?.tx_pool_queued,
        gasPrice: latestMetrics?.gas_price?.toString(),
        clientVersion: latestMetrics?.client_version,
        clientType: latestMetrics?.client_type,
        nodeType: latestMetrics?.node_type,
        syncMode: node.sync_mode,
        coinbase: isAnon ? null : latestMetrics?.coinbase,
        system: latestMetrics ? {
          cpuPercent: latestMetrics.cpu_percent,
          memoryPercent: latestMetrics.memory_percent,
          diskPercent: latestMetrics.disk_percent,
          diskUsedGb: latestMetrics.disk_used_gb,
          diskTotalGb: latestMetrics.disk_total_gb,
        } : null,
        storage: latestMetrics ? {
          chainDataSize: latestMetrics.chain_data_size,
          databaseSize: latestMetrics.database_size,
          storageType: latestMetrics.storage_type,
          storageModel: latestMetrics.storage_model,
          iopsEstimate: latestMetrics.iops_estimate,
          mountPoint: latestMetrics.mount_point,
          mountPercent: latestMetrics.mount_percent,
        } : null,
        os: latestMetrics ? {
          type: latestMetrics.os_type,
          release: latestMetrics.os_release,
          arch: latestMetrics.os_arch,
          kernel: latestMetrics.kernel_version,
        } : null,
        ipv4: isAnon ? null : latestMetrics?.ipv4,
        ipv6: isAnon ? null : latestMetrics?.ipv6,
        security: {
          score: latestMetrics?.security_score,
          issues: latestMetrics?.security_issues,
        },
        rpcLatencyMs: latestMetrics?.rpc_latency_ms,
        // #1149: node clock minus server receive time (ms); null = unmeasured
        clockOffsetMs: latestMetrics?.clock_offset_ms ?? null,
        lastSeen: latestMetrics?.collected_at,
        // Erigon dual sentry monitoring (Issue #14)
        sentries: isAnon ? null : latestMetrics?.sentries,
        // Docker image from nodes table
        dockerImage: isAnon ? null : node.docker_image,
        // Database deep-dive metrics (from nodes table, updated every ~5 min)
        database: (node.db_total_size) ? {
          engine: node.db_engine,
          totalSize: node.db_total_size,
          chaindata: node.db_chaindata_size,
          ancient: node.db_ancient_size,
        } : null,
        // XDPoS consensus data. #835: epoch falls back to the network's
        // current epoch (skynet.masternode_snapshots) when this node's own
        // row has no consensus_epoch — which is every row today, since
        // nothing populates that column. round/v2Active/chainId have no
        // equivalent fallback source (masternode_snapshots' `round` is a
        // 5-minute-stale snapshot value, not this node's live round, so
        // surfacing it here would trade one misleading value for another)
        // and stay as reported.
        consensus: latestMetrics ? {
          epoch: latestMetrics.consensus_epoch ?? networkEpoch?.epoch ?? null,
          epochProgress: latestMetrics.epoch_progress,
          v2Active: latestMetrics.consensus_v2,
          round: latestMetrics.consensus_round,
          chainId: latestMetrics.chain_id,
        } : null,
        // Composite health score (0-100)
        healthScore: latestMetrics?.health_score ?? 0,
      },
      incidents: {
        active: incidentsResult.rows,
        count: incidentsResult.rows.length,
      },
      commands: {
        pending: parseInt(commandsResult.rows[0]?.pending_commands || '0'),
      },
    });
  } catch (error: any) {
    console.error('Error fetching node status:', error);
    
    return NextResponse.json(
      { error: 'Failed to fetch node status', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
