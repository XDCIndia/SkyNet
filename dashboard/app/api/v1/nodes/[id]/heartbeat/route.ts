import { NextRequest, NextResponse } from 'next/server';
import { query, withTransaction } from '@/lib/db';
import { queryWithResilience } from '@/lib/db/resilient-client';
import { authenticateRequest, unauthorizedResponse, forbiddenResponse } from '@/lib/auth';
import { chainIdForNetwork } from '@/lib/chain-id';
import { safeForLog, logger } from '@/lib/logger';
import { normalizeHeartbeatBody } from '@/lib/heartbeat-normalize';
import { guardedFetch, GuardedFetchRefusedError } from '@/lib/guarded-fetch';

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
    // Annotated rather than left to inference: the fields below are
    // destructured untyped, which worked while this came straight from
    // JSON.parse (itself `any`). normalizeHeartbeatBody returns `unknown`, so
    // without the annotation inference would narrow `body` and break every
    // property access.
    let body: any;
    try {
      // #772: reconcile the Go agent's flat snake_case shape (cpu_pct,
      // disk_iops, os: "linux") to the nested camelCase shape destructured
      // below, so agent host-I/O metrics stop being dropped.
      body = normalizeHeartbeatBody(JSON.parse(sanitizedBody));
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

    // #544 (migration 035): node identity is (name, chain_id) — a name lookup
    // must be scoped to the heartbeat's chain or it can resolve to the wrong
    // chain's row. IS NOT DISTINCT FROM matches NULL chain_id correctly.
    const effectiveChainId = chainId ?? chainIdForNetwork(network) ?? null;

    // #806: node resolution/auto-create, the metrics insert, the node's
    // last_seen/last_heartbeat update, and the DB-size-history snapshot are
    // the same core write sequence flagged in #806 for the sibling
    // /api/v1/nodes/heartbeat route — a mid-sequence failure here has the
    // identical torn-state failure mode (metrics land but last_heartbeat
    // doesn't advance, or vice versa). All four now run inside one
    // withTransaction() (@/lib/db), which acquires exactly one connection
    // from the shared pool for this callback — this handler does not also
    // hold a separate connection, so still at most one per request.
    //
    // Per-statement retry (queryWithResilience's maxRetries/baseDelay) is
    // dropped in favor of transactional atomicity, matching how #807/#806
    // converted bulk-delete and the sibling heartbeat route: a transient
    // error now rolls back the whole cycle's writes instead of silently
    // retrying one statement while its neighbors already committed.
    // withTransaction() itself (lib/db/resilient-client.ts) retries the
    // whole callback on the same transient connection-loss codes
    // queryWithResilience used to retry per-statement (ECONNRESET etc, not
    // just serialization failures) — safe here because retrying only
    // replays BEGIN..COMMIT, none of which had committed on the connection
    // that was lost.
    //
    // Incident creation, the enode update, fork detection, the Reth FCU
    // check (a network call — must never share a transaction), and peer
    // detail collection all stay outside: they are independently
    // best-effort/error-contained (createIncident and
    // checkForForkAndCreateIncident already catch-and-log internally) and
    // not part of the "healthy but missing metrics" failure mode this issue
    // is about.
    const resolvedNodeId: string = await withTransaction(async (client) => {
      let resolvedId = nodeId;
      let nodeResult;
      if (isUUID) {
        nodeResult = await client.query(
          'SELECT id FROM skynet.nodes WHERE id = $1',
          [nodeId]
        );
      } else {
        // nodeId is a name string, look up by (name, chain_id)
        nodeResult = await client.query(
          'SELECT id FROM skynet.nodes WHERE name = $1 AND chain_id IS NOT DISTINCT FROM $2',
          [nodeId, effectiveChainId]
        );
        if (nodeResult.rows.length > 0) {
          resolvedId = nodeResult.rows[0].id;
        }
      }

      if (nodeResult.rows.length === 0) {
        // Auto-create node if it doesn't exist (chain_id included — #544:
        // chainless auto-creates were a source of NULL chain_id rows)
        // #904 — `host` and `role` are both NOT NULL in skynet.nodes with no
        // default. The sibling /api/v1/nodes/heartbeat route (and
        // lib/ethstats-ingest.ts) already handle this: host = '' since this
        // path has no host/IP info about the caller, role = 'fullnode' since
        // that's the only safe default (role also has a CHECK constraint
        // limiting it to masternode/fullnode/archive/rpc — an operator can
        // reclassify a node after it registers).
        const newNode = await client.query(
          `INSERT INTO skynet.nodes (name, host, role, network, chain_id, status, is_active, last_seen, client_type)
           VALUES ($1, '', 'fullnode', $2, $3, 'active', true, NOW(), $4)
           RETURNING id`,
          [nodeId, network || 'mainnet', effectiveChainId, clientType || 'unknown']
        );
        resolvedId = newNode.rows[0].id;
      }

      // Insert metrics with system resources
      await client.query(
        `INSERT INTO skynet.node_metrics
         (node_id, block_height, block_hash, peer_count, is_syncing, client_type, client_version,
          cpu_percent, memory_percent, disk_percent, disk_used_gb, disk_total_gb,
          storage_type, os_type, os_release, os_arch, kernel_version, ipv4,
          security_score, security_issues,
          disk_read_bps, disk_write_bps, disk_iops, net_rx_bps, net_tx_bps,
          collected_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, NOW())`,
        [
          resolvedId,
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
          security?.issues ? JSON.stringify(security.issues) : null,
          // #699: host I/O & bandwidth rates from the gopsutil-based Agent v2
          system?.diskReadBps ?? null,
          system?.diskWriteBps ?? null,
          system?.diskIops ?? null,
          system?.netRxBps ?? null,
          system?.netTxBps ?? null
        ]
      );

      // Update node's last_seen and network info
      await client.query(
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
          resolvedId,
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
        ]
      );

      // Record DB size history if database metrics present. Best-effort — a
      // savepoint here (this insert lost its `.catch()` in a prior merge) so
      // a failure can only roll back this one statement instead of aborting
      // the whole transaction. A bare `.catch()` alone is not enough: if the
      // insert fails and the error is merely swallowed in JS, the Postgres
      // transaction stays aborted, and Postgres silently turns the later
      // COMMIT into a no-op ROLLBACK — the node_metrics row this cycle just
      // wrote would vanish with no error ever surfacing.
      if (database?.totalSize) {
        await client.query('SAVEPOINT sp_db_size_history');
        try {
          await client.query(
            `INSERT INTO skynet.db_size_history (node_id, total_size, chaindata_size, ancient_size)
             VALUES ($1, $2, $3, $4)`,
            [resolvedId, database.totalSize, database.chaindata ?? null, database.ancient ?? null]
          );
        } catch (dbSizeErr: any) {
          await client.query('ROLLBACK TO SAVEPOINT sp_db_size_history');
          console.error(`[Heartbeat:${nodeId}] Failed to persist db size history:`, dbSizeErr?.message);
        }
      }

      return resolvedId;
    });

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
            ip?: string;
            client?: string;
            clientVersion?: string;
            caps?: string[];
            direction?: string;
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
          // #837: peer_enode is NOT NULL with no default — this INSERT used
          // to omit the column entirely, so every attempt (even once the
          // agent started sending peerDetails) failed with "null value in
          // column peer_enode violates not-null constraint", silently
          // swallowed by the catch below. The agent's admin_peers probe
          // always carries a real enode URI (agent/xdc_health.go PeerDetail),
          // but fall back to a synthetic, still-non-null value for any
          // sender that omits it rather than let the whole insert fail.
          const valuePlaceholders = peerRows.map((_, i) => {
            const base = i * 6;
            return `($1, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, NOW())`;
          }).join(', ');

          const flatValues: unknown[] = [resolvedNodeId];
          for (const p of peerRows) {
            const enode = p.enode && p.enode.length > 0
              ? p.enode.slice(0, 300)
              : `unknown://${(p.ip ?? 'unknown').slice(0, 250)}`;
            flatValues.push(
              enode,
              p.ip ?? '',
              p.client ?? 'unknown',
              (p.clientVersion ?? '').slice(0, 200),
              p.caps ?? [],
              p.direction ?? 'outbound',
            );
          }

          await queryWithResilience(
            `INSERT INTO skynet.peer_snapshots
               (node_id, peer_enode, remote_ip, client_type, client_version, protocols, direction, collected_at)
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
    // Get the node's rpc_url. #361: block_hash lives on skynet.node_metrics,
    // not skynet.nodes — take the latest reported head hash from metrics.
    const nodeResult = await query(
      `SELECT n.rpc_url, n.block_height,
              (SELECT m.block_hash
                 FROM skynet.node_metrics m
                WHERE m.node_id = n.id
                  AND m.block_hash IS NOT NULL
                ORDER BY m.collected_at DESC
                LIMIT 1) AS block_hash
         FROM skynet.nodes n
        WHERE n.id = $1`,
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

    // #965: node.rpc_url is a node-supplied value, screened at registration
    // time (hostValidationError) but not re-checked here before this
    // (mutating!) engine_forkchoiceUpdatedV1 call goes out — guardedFetch
    // re-screens the resolved host right before the network call.
    const response = await guardedFetch(node.rpc_url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
      context: `node ${nodeId} FCU`,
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
    if (err instanceof GuardedFetchRefusedError) {
      // Loud and attributable — never fold into the same silent debug path
      // as an ordinary "engine API not exposed" failure.
      logger.warn(`[FCU] ${nodeId} egress refused`, { nodeId, hostname: err.hostname, reason: err.reason });
      return;
    }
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
    // Check if any other node has same block height but different block_hash.
    // #361: block_hash is only persisted in skynet.node_metrics — read the
    // latest metric at this height per node instead of skynet.nodes.
    const result = await query(
      `SELECT n2.id, n2.name, m.block_hash, n2.client_type
       FROM skynet.nodes n2
       JOIN LATERAL (
         SELECT block_hash
           FROM skynet.node_metrics
          WHERE node_id = n2.id
            AND block_height = $1
            AND block_hash IS NOT NULL
          ORDER BY collected_at DESC
          LIMIT 1
       ) m ON true
       WHERE n2.id != $2
         AND m.block_hash != $3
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
