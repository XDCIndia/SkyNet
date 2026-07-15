import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { queryWithResilience } from '@/lib/db/resilient-client';
import { authenticateRequest, unauthorizedResponse, forbiddenResponse } from '@/lib/auth';
import { safeForLog } from '@/lib/logger';
import { finalizeUpgradePlan } from '@/lib/upgrades';

function normalizeClientType(client?: string): string {
  if (!client) return 'unknown';
  const lower = client.toLowerCase();
  if (lower.includes('geth')) return 'geth';
  if (lower.includes('erigon')) return 'erigon';
  if (lower.includes('nethermind')) return 'nethermind';
  if (lower.includes('reth')) return 'reth';
  if (lower.includes('xdc')) return 'xdc';
  return 'unknown';
}

function parseRemoteAddress(remoteAddress?: string): { ip: string | null; port: number | null } {
  if (!remoteAddress) return { ip: null, port: null };
  // Handles IPv4:port and [IPv6]:port. For IPv6 without brackets we fall back to last colon.
  const ipv6Match = remoteAddress.match(/^\[([0-9a-fA-F:]+)\]:(\d+)$/);
  if (ipv6Match) return { ip: ipv6Match[1]!, port: parseInt(ipv6Match[2]!, 10) };
  const parts = remoteAddress.split(':');
  if (parts.length >= 2) {
    const port = parseInt(parts.pop()!, 10);
    const ip = parts.join(':');
    return { ip, port: Number.isNaN(port) ? null : port };
  }
  return { ip: remoteAddress, port: null };
}

// Severity levels for incident classification (Issue #511)
type Severity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';

// Issue type to severity mapping (Issue #511)
const ISSUE_SEVERITY_MAP: Record<string, Severity> = {
  fork_detected: 'CRITICAL',
  sync_stall: 'HIGH',
  node_down: 'CRITICAL',
};

/**
 * Determine severity for peer_drop based on duration
 */
function getPeerDropSeverity(durationMinutes: number): Severity {
  return durationMinutes > 10 ? 'HIGH' : 'MEDIUM';
}

/**
 * Determine severity for disk_critical based on disk usage percentage
 */
function getDiskSeverity(diskPercent: number): Severity {
  if (diskPercent > 95) return 'CRITICAL';
  if (diskPercent > 85) return 'HIGH';
  return 'MEDIUM';
}

/**
 * Create incident with proper severity (Issue #511)
 */
async function createIncident(
  nodeId: string,
  type: string,
  severity: Severity,
  message: string,
  context?: Record<string, any>
): Promise<void> {
  try {
    await query(
      `INSERT INTO skynet.incidents 
       (node_id, type, severity, message, context, detected_at, status)
       VALUES ($1, $2, $3, $4, $5, NOW(), 'active')
       ON CONFLICT DO NOTHING`,
      [nodeId, type, severity, message, context ? JSON.stringify(context) : null]
    );
  } catch (error) {
    console.error(`Failed to create incident for node ${nodeId}:`, error);
  }
}

// POST /api/v1/nodes/[id]/heartbeat - Receive heartbeat from node agent
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const startTime = Date.now();
  const nodeId = (await params).id;

  // #270 / #275: Require authentication; enforce node-key ownership.
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    console.warn('[heartbeat:%s] Auth fail: %s | ip: %s', nodeId, auth.error, request.headers.get('x-forwarded-for') ?? 'unknown');
    return unauthorizedResponse(auth.error);
  }
  // Master keys (permissions=['*']) may write to any node (background jobs / ops tooling).
  if (auth.nodeId && !auth.permissions?.includes('*') && auth.nodeId !== nodeId) {
    console.warn('[heartbeat:%s] Auth fail: key node_id mismatch | key_node: %s | ip: %s', nodeId, auth.nodeId, request.headers.get('x-forwarded-for') ?? 'unknown');
    return forbiddenResponse('API key does not belong to this node');
  }

  try {
    // Parse heartbeat data with sanitization for malformed JSON (e.g., .03 -> 0.03)
    const rawBody = await request.text();
    const sanitizedBody = rawBody.replace(/":\s*\.(\d+)/g, '": 0.$1');
    let body;
    try {
      body = JSON.parse(sanitizedBody);
    } catch (e) {
      console.error(`[Heartbeat:${safeForLog(nodeId)}] Failed to parse JSON (fingerprint: ${safeForLog(rawBody.substring(0, 32))})`);
      return NextResponse.json(
        { error: 'Invalid JSON in heartbeat' },
        { status: 400 }
      );
    }
    let { 
      blockHeight, 
      blockHash,
      peerCount, 
      isSyncing, 
      clientType,
      version,
      network,
      chainId,
      enode,
      coinbase,
      fingerprint,
      os,
      system,
      security,
      storageType,
      dbEngine,
      stalled,
      lastRestart,
      // New fields for enhanced alerting
      forkDetected,
      peerDropDuration,
      diskCritical,
      dockerImage,
      stateScheme,
      startupParams,
      // Database metrics (sent every ~10th heartbeat)
      database,
    } = body;

    // Issue #58: Pre-flight validation — reject incomplete heartbeats early
    {
      const preflightErrors: string[] = [];
      if (!body.nodeName && !nodeId) {
        preflightErrors.push('nodeName is required');
      }
      if (!body.chainId && !body.network) {
        preflightErrors.push('chainId or network is required');
      }
      if (!clientType || clientType === '') {
        preflightErrors.push('clientType is required');
      }
      if (preflightErrors.length > 0) {
        return NextResponse.json(
          {
            success: false,
            error: 'Pre-flight validation failed',
            details: preflightErrors,
          },
          { status: 400 }
        );
      }
    }

    // Normalize clientType from version string if needed
    if (clientType === 'XDC' || clientType === 'unknown' || !clientType) {
      if (version) {
        const v = version.toLowerCase();
        if (v.includes('nethermind')) clientType = 'nethermind';
        else if (v.includes('erigon')) clientType = 'erigon';
        else if (v.includes('reth')) clientType = 'reth';
        else if (v.includes('xdc') || v.includes('geth')) clientType = 'geth';
      }
    }

    // Check if node exists — support both UUID and name lookups
    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(nodeId);
    let resolvedNodeId = nodeId;
    
    let nodeResult;
    if (isUUID) {
      nodeResult = await queryWithResilience(
        'SELECT id FROM skynet.nodes WHERE id = $1',
        [nodeId],
        { maxRetries: 3, baseDelay: 100 }
      );
    } else {
      // nodeId is a name string, look up by name
      nodeResult = await queryWithResilience(
        'SELECT id FROM skynet.nodes WHERE name = $1',
        [nodeId],
        { maxRetries: 3, baseDelay: 100 }
      );
      if (nodeResult.rows.length > 0) {
        resolvedNodeId = nodeResult.rows[0].id;
      }
    }

    if (nodeResult.rows.length === 0) {
      // Auto-create node if it doesn't exist
      const newNode = await queryWithResilience(
        `INSERT INTO skynet.nodes (name, network, status, is_active, last_seen, client_type)
         VALUES ($1, $2, 'active', true, NOW(), $3)
         RETURNING id`,
        [nodeId, network || 'mainnet', clientType || 'unknown'],
        { maxRetries: 2, baseDelay: 100 }
      );
      resolvedNodeId = newNode.rows[0].id;
    }

    // Insert metrics with system resources (with retry)
    await queryWithResilience(
      `INSERT INTO skynet.node_metrics 
       (node_id, block_height, block_hash, peer_count, is_syncing, client_type, client_version, 
        cpu_percent, memory_percent, disk_percent, disk_used_gb, disk_total_gb,
        storage_type, os_type, os_release, os_arch, kernel_version, ipv4,
        security_score, security_issues, collected_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, NOW())`,
      [
        resolvedNodeId,
        blockHeight || 0,
        blockHash || null,
        peerCount || 0,
        isSyncing || false,
        clientType || 'unknown',
        version || '',
        system?.cpuPercent ?? null,
        system?.memoryPercent ?? null,
        system?.diskPercent ?? null,
        system?.diskUsedGb ?? null,
        system?.diskTotalGb ?? null,
        storageType || null,
        os?.type || null,
        os?.release || null,
        os?.arch || null,
        os?.kernel || null,
        os?.ipv4 || null,
        security?.score ?? null,
        security?.issues ? JSON.stringify(security.issues) : null
      ],
      { maxRetries: 3, baseDelay: 100 }
    );

    // Update node's last_seen and network info
    await queryWithResilience(
      `UPDATE skynet.nodes 
       SET last_seen = NOW(),
           last_heartbeat = NOW(),
           is_active = true,
           block_height = COALESCE($2, block_height),
           peer_count = COALESCE($3, peer_count),
           is_syncing = COALESCE($4, is_syncing),
           client_type = CASE
                           WHEN client_type IN ('reth','nethermind','erigon') THEN client_type
                           ELSE COALESCE($5, client_type)
                         END,
           client_version = CASE
                              WHEN client_type IN ('reth','nethermind','erigon')
                                   AND $5 IS NOT NULL AND $5 != client_type THEN client_version
                              ELSE COALESCE($6, client_version)
                            END,
           network = CASE
                      WHEN network = 'apothem' THEN 'apothem'
                      ELSE COALESCE($7, network)
                    END,
           chain_id = CASE
                        WHEN network = 'apothem' THEN 51
                        WHEN network = 'mainnet'  THEN 50
                        ELSE COALESCE($8, chain_id)
                      END,
           coinbase = COALESCE($9, coinbase),
           fingerprint = COALESCE($10, fingerprint),
           os_info = COALESCE($11, os_info),
           os_type = COALESCE($12, os_type),
           os_release = COALESCE($13, os_release),
           os_arch = COALESCE($14, os_arch),
           kernel_version = COALESCE($15, kernel_version),
           cpu_percent = COALESCE($16, cpu_percent),
           memory_percent = COALESCE($17, memory_percent),
           disk_percent = COALESCE($18, disk_percent),
           disk_used_gb = COALESCE($19, disk_used_gb),
           disk_total_gb = COALESCE($20, disk_total_gb),
           storage_type = COALESCE($21, storage_type),
           security_score = COALESCE($22, security_score),
           security_issues = COALESCE($23, security_issues),
           ipv4 = COALESCE($24, ipv4),
           docker_image = COALESCE($25, docker_image),
           state_scheme = COALESCE($26, state_scheme),
           startup_params = COALESCE($27, startup_params),
           db_engine = COALESCE($28, db_engine),
           db_total_size = COALESCE($29, db_total_size),
           db_chaindata_size = COALESCE($30, db_chaindata_size),
           db_ancient_size = COALESCE($31, db_ancient_size)
       WHERE id = $1`,
      [
        resolvedNodeId,
        blockHeight !== undefined && blockHeight !== null ? Number(blockHeight) : null,
        peerCount !== undefined && peerCount !== null ? Number(peerCount) : null,
        isSyncing ?? null,
        clientType || null, 
        version || null, 
        network || null, 
        chainId ?? null, 
        coinbase || null, 
        fingerprint || null,
        os ? JSON.stringify(os) : null,
        os?.type || null,
        os?.release || null,
        os?.arch || null,
        os?.kernel || null,
        system?.cpuPercent ?? null,
        system?.memoryPercent ?? null,
        system?.diskPercent ?? null,
        system?.diskUsedGb ?? null,
        system?.diskTotalGb ?? null,
        storageType || null,
        security?.score ?? null,
        security?.issues ? JSON.stringify(security.issues) : null,
        os?.ipv4 || null,
        dockerImage || null,
        stateScheme || null,
        startupParams || null,
        dbEngine || database?.engine || null,
        database?.totalSize ?? null,
        database?.chaindata ?? null,
        database?.ancient ?? null,
      ],
      { maxRetries: 3, baseDelay: 100 }
    );

    // Record DB size history if database metrics present
    if (database?.totalSize) {
      await queryWithResilience(
        `INSERT INTO skynet.db_size_history (node_id, total_size, chaindata_size, ancient_size)
         VALUES ($1, $2, $3, $4)`,
        [resolvedNodeId, database.totalSize, database.chaindata ?? null, database.ancient ?? null],
        { maxRetries: 2, baseDelay: 50 }
      ).catch((err: unknown) => {
        // Non-fatal: don't break heartbeats for history writes
        console.error(`[Heartbeat:${nodeId}] DB history insert failed:`, err);
      });
    }

    // Update enode if provided
    if (enode) {
      await queryWithResilience(
        `UPDATE skynet.nodes SET enode = $1 WHERE id = $2 AND (enode IS NULL OR enode != $1)`,
        [enode, resolvedNodeId],
        { maxRetries: 2, baseDelay: 50 }
      );
    }

    // Enhanced Incident Creation with Severity Classification (Issue #511)
    
    // Fork detection - CRITICAL
    if (forkDetected === true) {
      await createIncident(
        resolvedNodeId,
        'fork_detected',
        'CRITICAL',
        `Fork detected at block ${blockHeight}`,
        { blockHeight, clientType, version }
      );
    }
    
    // Sync stall - HIGH
    if (stalled === true) {
      await createIncident(
        resolvedNodeId,
        'sync_stall',
        'HIGH',
        `Block stalled at ${blockHeight} for 5+ minutes with ${peerCount} peers`,
        { blockHeight, peerCount, clientType }
      );
    }
    
    // Peer drop with duration
    if (peerDropDuration && peerDropDuration > 0) {
      const severity = getPeerDropSeverity(peerDropDuration);
      await createIncident(
        resolvedNodeId,
        'peer_drop',
        severity,
        `Peer count dropped for ${peerDropDuration} minutes`,
        { peerCount, durationMinutes: peerDropDuration }
      );
    }
    
    // Disk critical with severity based on usage
    if (diskCritical === true && system?.diskPercent) {
      const severity = getDiskSeverity(system.diskPercent);
      await createIncident(
        resolvedNodeId,
        'disk_critical',
        severity,
        `Disk usage critical at ${system.diskPercent}%`,
        { diskPercent: system.diskPercent, diskUsedGb: system.diskUsedGb }
      );
    }

    // Update node with stalled status and last restart time
    if (lastRestart) {
      await queryWithResilience(
        `UPDATE skynet.nodes SET stalled = $2, last_restart = $3::timestamptz WHERE id = $1`,
        [resolvedNodeId, stalled === true, lastRestart],
        { maxRetries: 2, baseDelay: 50 }
      );
    } else {
      await queryWithResilience(
        `UPDATE skynet.nodes SET stalled = $2 WHERE id = $1`,
        [resolvedNodeId, stalled === true],
        { maxRetries: 2, baseDelay: 50 }
      );
    }

    // Issue #452: Fork Detection - Check for divergence when blockHash is provided
    if (blockHash && blockHeight) {
      await checkForForkAndCreateIncident(resolvedNodeId, blockHeight, blockHash, clientType);
    }

    // Issue #36: Reth FCU Monitor
    // If the reporting node is reth, check engine_forkchoiceUpdatedV1 status.
    // rpcUrl stored on the node record is used for the engine API call.
    if (clientType === 'reth') {
      checkRethFCUStatus(resolvedNodeId).catch(err =>
        console.error(`[FCU:${nodeId}] FCU check error:`, err)
      );
    }

    // Peer details collection (sent every ~5th heartbeat from agent)
    if (body.peerDetails && Array.isArray(body.peerDetails.peers) && body.peerDetails.peers.length > 0) {
      try {
        const peerDetails = body.peerDetails as {
          peers: Array<{
            enode?: string;
            id?: string;
            remoteAddress?: string;
            remotePort?: number;
            ip?: string;
            client?: string;
            clientType?: string;
            clientVersion?: string;
            caps?: string[];
            protocols?: string[];
            direction?: string;
            asn?: string;
            name?: string;
          }>;
          diversity?: {
            geth?: number;
            erigon?: number;
            nethermind?: number;
            reth?: number;
            unknown?: number;
          };
        };

        // Delete old snapshots — keep only the 2 most recent batches
        await queryWithResilience(
          `DELETE FROM skynet.peer_snapshots
           WHERE node_id = $1
             AND collected_at < (
               SELECT COALESCE(
                 (SELECT collected_at
                  FROM skynet.peer_snapshots
                  WHERE node_id = $1
                  ORDER BY collected_at DESC
                  LIMIT 1 OFFSET 1),
                 '1970-01-01'
               )
             )`,
          [resolvedNodeId],
          { maxRetries: 2, baseDelay: 50 }
        );

        // Bulk-insert new peers (up to 50)
        const peerRows = peerDetails.peers.slice(0, 50);
        if (peerRows.length > 0) {
          const valuePlaceholders = peerRows.map((_, i) => {
            const base = i * 9;
            return `($1, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10}, NOW())`;
          }).join(', ');

          const flatValues: unknown[] = [resolvedNodeId];
          for (let i = 0; i < peerRows.length; i++) {
            const p = peerRows[i]!;
            const address = parseRemoteAddress(p.remoteAddress);
            const ip = p.ip ?? address.ip ?? '';
            const port = p.remotePort ?? address.port ?? null;
            const clientType = normalizeClientType(p.clientType ?? p.client ?? p.clientVersion);
            const clientVersion = p.clientVersion ?? p.client ?? 'unknown';
            const protocols = p.protocols ?? p.caps ?? [];
            const direction = p.direction ?? 'outbound';
            const asn = p.asn ?? null;
            const peerName = p.name ?? clientVersion;
            let enode = p.enode;
            if (!enode && p.id) {
              enode = p.id.startsWith('enode://') ? p.id : `enode://${p.id}@${ip}:${port ?? 30303}`;
            }
            if (!enode) {
              enode = `unknown://${ip}:${port ?? i}`;
            }
            flatValues.push(
              enode,
              peerName,
              ip,
              port,
              clientType,
              clientVersion.slice(0, 200),
              protocols,
              direction,
              asn,
            );
          }

          await queryWithResilience(
            `INSERT INTO skynet.peer_snapshots
               (node_id, peer_enode, peer_name, remote_ip, remote_port, client_type, client_version, protocols, direction, asn, collected_at)
             VALUES ${valuePlaceholders}`,
            flatValues,
            { maxRetries: 2, baseDelay: 50 }
          );
        }

        // Update diversity counts in nodes table
        const div = peerDetails.diversity ?? {};
        await queryWithResilience(
          `UPDATE skynet.nodes
           SET peer_geth    = $2,
               peer_erigon  = $3,
               peer_nm      = $4,
               peer_reth    = $5,
               peer_unknown = $6
           WHERE id = $1`,
          [
            resolvedNodeId,
            div.geth ?? 0,
            div.erigon ?? 0,
            div.nethermind ?? 0,
            div.reth ?? 0,
            div.unknown ?? 0,
          ],
          { maxRetries: 2, baseDelay: 50 }
        );

        console.log(`[Heartbeat:${nodeId}] Stored ${peerRows.length} peer snapshots`);
      } catch (peerErr) {
        // Non-fatal — log but don't fail the heartbeat
        console.error(`[Heartbeat:${nodeId}] Peer snapshot error:`, peerErr);
      }
    }

    const duration = Date.now() - startTime;

    // Auto-complete in-progress upgrade progress if heartbeat reports target version
    if (version) {
      await queryWithResilience(
        `UPDATE skynet.upgrade_plan_node_progress
         SET status = 'completed',
             completed_at = NOW(),
             result = COALESCE(result, '{}'::jsonb) || jsonb_build_object('autoCompletedByHeartbeat', true)
         WHERE node_id = $1
           AND status = 'in_progress'
           AND target_version IS NOT NULL
           AND position(target_version in $2) > 0`,
        [resolvedNodeId, version],
        { maxRetries: 2, baseDelay: 50 }
      ).catch((err: unknown) => {
        console.error(`[Heartbeat:${nodeId}] Auto-complete upgrade progress failed:`, err);
      });

      // Finalize any in-progress plans for this node if all nodes are now terminal
      try {
        const plans = await queryWithResilience(
          `SELECT DISTINCT plan_id
           FROM skynet.upgrade_plan_node_progress
           WHERE node_id = $1`,
          [resolvedNodeId],
          { maxRetries: 2, baseDelay: 50 }
        );

        for (const row of plans.rows) {
          const summaryResult = await queryWithResilience(
            `SELECT
               COUNT(*) FILTER (WHERE status = 'completed') AS completed,
               COUNT(*) FILTER (WHERE status = 'failed') AS failed,
               COUNT(*) AS total
             FROM skynet.upgrade_plan_node_progress
             WHERE plan_id = $1`,
            [row.plan_id],
            { maxRetries: 2, baseDelay: 50 }
          );
          const summary = summaryResult.rows[0];
          if (summary && Number(summary.completed) + Number(summary.failed) === Number(summary.total)) {
            const planStatus = Number(summary.failed) > 0 ? 'failed' : 'completed';
            await finalizeUpgradePlan(row.plan_id, planStatus, 'heartbeat');
          }
        }
      } catch (err) {
        console.error(`[Heartbeat:${nodeId}] Finalize upgrade plan failed:`, err);
      }
    }

    return NextResponse.json({
      success: true,
      message: 'Heartbeat recorded',
      nodeId,
      durationMs: duration,
      timestamp: new Date().toISOString()
    });

  } catch (error) {
    console.error(`[Heartbeat:${nodeId}] Error processing heartbeat:`, error);
    
    // Return 500 with Retry-After header for agent backoff (Issue #501)
    const response = NextResponse.json(
      { 
        error: 'Failed to process heartbeat',
        nodeId,
        timestamp: new Date().toISOString()
      },
      { status: 500 }
    );
    
    // Add Retry-After header so agents back off properly
    response.headers.set('Retry-After', '30');
    
    return response;
  }
}

// GET /api/v1/nodes/[id]/heartbeat - Get latest heartbeat for node
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const nodeId = (await params).id;

    const result = await queryWithResilience(
      `SELECT block_height, peer_count, is_syncing, client_type, version, collected_at
       FROM skynet.node_metrics
       WHERE node_id = $1
       ORDER BY collected_at DESC
       LIMIT 1`,
      [nodeId],
      { maxRetries: 2, baseDelay: 50 }
    );

    if (result.rows.length === 0) {
      return NextResponse.json(
        { error: 'No heartbeats found for this node' },
        { status: 404 }
      );
    }

    return NextResponse.json({
      success: true,
      data: result.rows[0]
    });

  } catch (error) {
    console.error('Error fetching heartbeat:', error);
    return NextResponse.json(
      { error: 'Failed to fetch heartbeat' },
      { status: 500 }
    );
  }
}

// ─────────────────────────────────────────────────────────────
// Issue #36: Reth FCU Monitor
// Queries engine_forkchoiceUpdatedV1 and stores the FCU status.
// ─────────────────────────────────────────────────────────────

async function checkRethFCUStatus(nodeId: string): Promise<void> {
  try {
    // Get the node's rpc_url
    const nodeResult = await query(
      'SELECT rpc_url, block_hash, block_height FROM skynet.nodes WHERE id = $1',
      [nodeId]
    );
    const node = nodeResult.rows[0];
    if (!node?.rpc_url) return; // No RPC URL configured — skip

    const headHash = node.block_hash || '0x0000000000000000000000000000000000000000000000000000000000000000';
    const safeHash = headHash;
    const finalHash = headHash;

    // Call engine_forkchoiceUpdatedV1 via JSON-RPC
    const payload = {
      jsonrpc: '2.0',
      id: 1,
      method: 'engine_forkchoiceUpdatedV1',
      params: [
        {
          headBlockHash:      headHash,
          safeBlockHash:      safeHash,
          finalizedBlockHash: finalHash,
        },
        null,
      ],
    };

    const response = await fetch(node.rpc_url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });

    if (!response.ok) return;

    const json = await response.json();
    const fcuStatus: string = json?.result?.payloadStatus?.status ?? 'UNKNOWN';

    // Store FCU status on the node record
    await query(
      `UPDATE skynet.nodes
       SET fcu_status = $1, fcu_checked_at = NOW()
       WHERE id = $2`,
      [fcuStatus, nodeId]
    ).catch(() => {
      // Column may not exist yet; silently ignore
    });

    if (fcuStatus === 'SYNCING') {
      console.warn(`[FCU] Reth node ${nodeId} reports FCU=SYNCING`);
    }
  } catch (err: any) {
    // Non-fatal — engine API may not be exposed
    console.debug(`[FCU] ${nodeId} FCU check skipped: ${err.message}`);
  }
}

// Issue #452: Check for fork and create incident if divergence detected
async function checkForForkAndCreateIncident(
  nodeId: string, 
  blockHeight: number, 
  blockHash: string,
  clientType: string = 'unknown'
): Promise<void> {
  try {
    // Check if any other node has same block height but different block_hash
    const result = await query(
      `SELECT n2.id, n2.name, n2.block_hash, n2.client_type 
       FROM skynet.nodes n2
       WHERE n2.block_height = $1 
         AND n2.id != $2 
         AND n2.block_hash != $3
         AND n2.is_active = true
       LIMIT 1`,
      [blockHeight, nodeId, blockHash]
    );

    if (result.rows.length === 0) {
      return; // No fork detected
    }

    // Fork detected! Get this node's name
    const nodeResult = await query(
      'SELECT name FROM skynet.nodes WHERE id = $1',
      [nodeId]
    );
    const nodeName = nodeResult.rows[0]?.name || nodeId;

    // Create fingerprint for deduplication
    const fingerprint = `fork-${blockHeight}-${blockHash.substring(0, 16)}`;

    // Check if incident already exists for this block height
    const existingResult = await query(
      `SELECT id FROM skynet.incidents 
       WHERE fingerprint = $1 AND status IN ('open', 'active')
       LIMIT 1`,
      [fingerprint]
    );

    if (existingResult.rows.length > 0) {
      return; // Incident already exists
    }

    // Create CRITICAL incident (Issue #452)
    const divergentNode = result.rows[0];

    await query(
      `INSERT INTO skynet.incidents 
       (node_id, type, severity, fingerprint, message, title, description, context, status, first_seen, last_seen, occurrence_count, auto_detected)
       VALUES ($1, 'fork_detected', 'CRITICAL', $2, $3, $4, $5, $6, 'active', NOW(), NOW(), 1, true)`,
      [
        nodeId,
        fingerprint,
        `Fork detected at block ${blockHeight}. ${nodeName} (${clientType}): ${blockHash} vs ${divergentNode.name} (${divergentNode.client_type}): ${divergentNode.block_hash}`,
        `Fork Detected at Block #${blockHeight}`,
        `Network fork detected at block height ${blockHeight}. Node ${nodeName} (${clientType}) has divergent block hash ${blockHash} compared to ${divergentNode.name}.`,
        JSON.stringify({
          blockHeight,
          divergentNode: { id: nodeId, name: nodeName, blockHash, clientType },
          otherNode: { 
            id: divergentNode.id, 
            name: divergentNode.name, 
            blockHash: divergentNode.block_hash,
            clientType: divergentNode.client_type 
          },
          detectedAt: new Date().toISOString()
        })
      ]
    );

    console.log(`FORK DETECTED at block ${blockHeight} by node ${safeForLog(nodeName)}`);
  } catch (error) {
    console.error('Error checking for fork:', error);
    // Don't throw - we don't want fork detection to break heartbeats
  }
}
