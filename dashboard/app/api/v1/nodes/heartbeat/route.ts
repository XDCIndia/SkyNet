import { NextRequest, NextResponse } from 'next/server';
import { Pool } from 'pg';
import { broadcastNewBlock, broadcastNodeStatus } from '@/lib/websocket';
import { authenticateRequest, unauthorizedResponse, forbiddenResponse } from '@/lib/auth';
import { safeForLog } from '@/lib/logger';

const pool = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgresql://gateway:gateway@localhost:5433/xdc_gateway'
});

export async function POST(request: NextRequest) {
  // #270 / #275: Require authentication on all heartbeat writes.
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    console.warn('[heartbeat] Auth fail:', auth.error, '| ip:', request.headers.get('x-forwarded-for') ?? 'unknown');
    return unauthorizedResponse(auth.error);
  }

  const client = await pool.connect();
  let body: any;
  try {
    // Issue #38: log JSON parse errors instead of silently dropping them
    try {
      body = await request.json();
    } catch (parseError: any) {
      console.error('[heartbeat] JSON parse error from', request.headers.get('x-forwarded-for') ?? 'unknown', ':', parseError.message);
      return NextResponse.json(
        { success: false, error: 'Invalid JSON body', detail: parseError.message },
        { status: 400 }
      );
    }

    // Support both official agent format and legacy format
    const nodeId     = body.nodeId;
    const blockHeight = body.blockHeight ?? 0;
    const peerCount  = body.peerCount ?? 0;
    const network    = body.network ?? 'mainnet';
    const isSyncing  = body.syncing ?? body.isSyncing ?? false;
    // Issue #32 — Client type auto-detection from RPC fingerprint
    // If clientType not provided or 'unknown', detect from web3_clientVersion string.
    let clientType = body.clientType ?? 'unknown';
    const clientVersionRaw: string = body.clientVersion ?? '';
    if (!clientType || clientType === 'unknown' || clientType === '') {
      const cv = clientVersionRaw.toLowerCase();
      if (cv.includes('nethermind')) clientType = 'nethermind';
      else if (cv.includes('erigon')) clientType = 'erigon';
      else if (cv.includes('reth')) clientType = 'reth';
      else if (cv.includes('xdc') || cv.includes('geth') || cv.includes('go-ethereum')) clientType = 'geth';
    }

    // Rich fields from official skynet-agent.sh
    const sys        = body.system ?? {};
    const cpuPct     = sys.cpuPercent   ?? body.cpuPercent    ?? 0;
    const memPct     = sys.memoryPercent?? body.memoryPercent ?? 0;
    const diskPct    = sys.diskPercent  ?? body.diskPercent   ?? 0;
    const diskUsed   = sys.diskUsedGb   ?? 0;
    const diskTotal  = sys.diskTotalGb  ?? 0;
    const txPending  = body.txPool?.pending ?? 0;
    const txQueued   = body.txPool?.queued  ?? 0;
    const gasPrice   = body.gasPrice ? parseInt(body.gasPrice, 16) || 0 : 0;
    const rpcLatency = body.rpcLatencyMs ?? 0;
    const syncPct    = body.syncProgress ?? null;
    const coinbase   = body.coinbase  ?? null;
    const clientVer  = body.clientVersion ?? null;
    const nodeType   = body.nodeType  ?? 'fullnode';
    const ipv4       = body.ipv4      ?? null;
    const osType     = body.os?.type     ?? null;
    const osRelease  = body.os?.release  ?? null;
    const osArch     = body.os?.arch     ?? null;
    const kernelVer  = body.os?.kernel   ?? null;
    const secScore   = body.security?.score ?? null;
    const dockerImg  = body.dockerImage ?? null;
    const healthScore = body.healthScore ?? null;

    // Consensus fields
    const consensus       = body.consensus ?? {};
    const consensusEpoch  = consensus.epoch   ?? null;
    const consensusRound  = consensus.round   ?? null;
    const consensusV2     = consensus.v2Active ?? false;
    const epochProgress   = consensus.epochProgress ?? null;
    const chainId         = body.chainId ?? consensus.chainId ?? null;

    // Genesis/ChainID verification (Issue #30)
    const GENESIS_HASHES: Record<number, string> = {
      50: '0x4a9d748bd78a8d0385b67788c2435dcdb914f98a96250b68863a1f8b7642d6b1', // Mainnet
      51: '0xbdea51faab8a1c4f1b7f0f56a63c8c3e1f2b0e6a3d9c5f7e2b4a8d1c6e9f3a7', // Apothem
    };
    const genesisHash = body.genesisHash ?? null;
    let genesisWarning: string | null = null;
    if (genesisHash && chainId) {
      const expectedGenesis = GENESIS_HASHES[Number(chainId)];
      if (expectedGenesis && genesisHash.toLowerCase() !== expectedGenesis.toLowerCase()) {
        genesisWarning = `Genesis hash mismatch for chainId ${chainId}: expected ${expectedGenesis}, got ${genesisHash}`;
        console.warn(`[heartbeat] ${safeForLog(genesisWarning)} (node: ${safeForLog(nodeId)})`);
        // We still accept the heartbeat but flag it — return a warning in response
      }
    }

    // Database metrics (from SkyOne DB collection, ~every 5 min)
    const dbMetrics  = body.database ?? null;
    const dbEngine   = dbMetrics?.engine ?? null;
    const dbTotal    = dbMetrics?.totalSize ?? null;
    const dbChaindata = dbMetrics?.chaindata ?? null;
    const dbAncient  = dbMetrics?.ancient ?? null;
    const dbState    = dbMetrics?.state ?? null;

    if (!nodeId) {
      return NextResponse.json({ success: false, error: 'nodeId required' }, { status: 400 });
    }

    // #177 — validate nodeId is a UUID (v1–v5). Reject early to avoid burning
    // a DB roundtrip on obviously malformed payloads.
    const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (typeof nodeId !== 'string' || !UUID_REGEX.test(nodeId)) {
      return NextResponse.json(
        { success: false, error: 'nodeId must be a valid UUID', code: 'INVALID_NODE_ID' },
        { status: 400 }
      );
    }

    // #275: Node-ownership check — a node-specific key must only write its own heartbeat.
    // Master keys (permissions=['*']) bypass this to allow background jobs / ops tooling.
    if (auth.nodeId && !auth.permissions?.includes('*') && auth.nodeId !== nodeId) {
      console.warn('[heartbeat] Auth fail: key node_id mismatch | key_node:', auth.nodeId, '| target_node:', nodeId, '| ip:', request.headers.get('x-forwarded-for') ?? 'unknown');
      return forbiddenResponse('API key does not belong to this node');
    }

    // Upsert node record — update network based on chain_id from heartbeat
    // Fix #29: always set both last_heartbeat AND last_seen to NOW() so API returns the freshest timestamp
    // #207 — `host` is NOT NULL in skynet.nodes. Include it with an empty
    // default; the ON CONFLICT path intentionally does NOT touch host, so
    // existing rows keep the value set at registration.
    await client.query(
      `INSERT INTO skynet.nodes
         (id, name, host, role, network, status, last_heartbeat, last_seen, client_type, ipv4, coinbase, is_active, docker_image, health_score, chain_id)
       VALUES ($1, $2, '', 'fullnode', $3, 'active', NOW(), NOW(), $4, $5, $6, true, $10, $11, $12)
       ON CONFLICT (id) DO UPDATE SET
         network        = $3,
         status         = 'active',
         last_heartbeat = NOW(),
         last_seen      = NOW(),
         block_height   = $7,
         peer_count     = $8,
         is_syncing     = $9,
         client_type    = EXCLUDED.client_type,
         ipv4           = COALESCE(EXCLUDED.ipv4, skynet.nodes.ipv4),
         coinbase       = COALESCE(EXCLUDED.coinbase, skynet.nodes.coinbase),
         docker_image   = COALESCE(EXCLUDED.docker_image, skynet.nodes.docker_image),
         health_score   = COALESCE(EXCLUDED.health_score, skynet.nodes.health_score),
         chain_id       = EXCLUDED.chain_id`,
      [nodeId, nodeId, network, clientType, ipv4, coinbase, blockHeight, peerCount, isSyncing, dockerImg, healthScore, chainId]
    );

    // Insert full metrics row (including DB size columns)
    await client.query(
      `INSERT INTO skynet.node_metrics (
         node_id, block_height, peer_count, is_syncing, sync_percent,
         cpu_percent, memory_percent, disk_percent, disk_used_gb, disk_total_gb,
         tx_pool_pending, tx_pool_queued, gas_price, rpc_latency_ms,
         client_type, client_version, node_type, coinbase,
         ipv4, os_type, os_release, os_arch, kernel_version,
         db_engine, db_total_size, db_chaindata_size, db_ancient_size, db_state_size,
         consensus_epoch, consensus_round, consensus_v2, epoch_progress, chain_id,
         health_score,
         collected_at
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
         $11,$12,$13,$14,$15,$16,$17,$18,
         $19,$20,$21,$22,$23,
         $24,$25,$26,$27,$28,
         $29,$30,$31,$32,$33,
         $34,
         NOW()
       )`,
      [
        nodeId, blockHeight, peerCount, isSyncing, syncPct,
        cpuPct, memPct, diskPct, diskUsed, diskTotal,
        txPending, txQueued, gasPrice, rpcLatency,
        clientType, clientVer, nodeType, coinbase,
        ipv4, osType, osRelease, osArch, kernelVer,
        dbEngine, dbTotal, dbChaindata, dbAncient, dbState,
        consensusEpoch, consensusRound, consensusV2, epochProgress, chainId,
        healthScore,
      ]
    );

    // Record DB history snapshot (max 1 per 10 min per node) when DB data is present
    if (dbTotal !== null) {
      await client.query(
        `INSERT INTO skynet.db_size_history (node_id, total_size, chaindata_size, ancient_size)
         SELECT $1, $2, $3, $4
         WHERE NOT EXISTS (
           SELECT 1 FROM skynet.db_size_history
           WHERE node_id = $1
             AND recorded_at > NOW() - INTERVAL '10 minutes'
         )`,
        [nodeId, dbTotal, dbChaindata, dbAncient]
      );
    }

    // Sync timing: start tracking when node begins syncing
    await client.query(
      `UPDATE skynet.nodes
       SET sync_started_at = NOW(), sync_start_block = $1, sync_target_block = $2
       WHERE id = $3 AND sync_started_at IS NULL AND $4 = true`,
      [blockHeight, blockHeight, nodeId, isSyncing]
    );

    // Sync timing: mark complete when node finishes syncing
    await client.query(
      `UPDATE skynet.nodes
       SET sync_completed_at = NOW(),
           sync_duration_seconds = EXTRACT(EPOCH FROM NOW() - sync_started_at)::BIGINT
       WHERE id = $1 AND sync_started_at IS NOT NULL AND sync_completed_at IS NULL AND $2 = false AND $3 > 0`,
      [nodeId, isSyncing, blockHeight]
    );

    // Sync timing: keep target block updated while syncing
    await client.query(
      `UPDATE skynet.nodes SET sync_target_block = $1
       WHERE id = $2 AND $3 = true AND $1 > COALESCE(sync_target_block, 0)`,
      [blockHeight, nodeId, isSyncing]
    );

    // Async alert evaluation — fire-and-forget, don't block heartbeat response
    // Evaluate every 5th heartbeat to reduce DB load (use modulo on timestamp minutes)
    const now = new Date();
    if (now.getMinutes() % 5 === 0) {
      evaluateAlertsAsync(client, nodeId).catch(err =>
        console.error('Background alert evaluation error:', err)
      );
    }

    // Issue #15: broadcast real-time WS events (fire-and-forget)
    try {
      // block:new — notify if block height changed
      broadcastNewBlock({ nodeId, blockHeight });
      // node:status — derive current status
      const nodeStatus = isSyncing ? 'syncing' : 'online';
      broadcastNodeStatus({ nodeId, status: nodeStatus as any, blockHeight, peerCount });
    } catch (_wsErr) {
      // WS errors must never break the heartbeat response
    }

    return NextResponse.json({
      success: true,
      data: { ok: true },
      ...(genesisWarning ? { warning: genesisWarning } : {}),
    });
  } catch (error: any) {
    console.error('Heartbeat error:', error.message);
    return NextResponse.json(
      { success: false, error: error.message },
      { status: 500 }
    );
  } finally {
    client.release();
  }
}

// Lightweight alert evaluation — only checks the node that just sent a heartbeat
async function evaluateAlertsAsync(client: any, nodeId: string): Promise<void> {
  try {
    // Get latest metrics for this node
    const metricsResult = await client.query(`
      SELECT disk_percent, cpu_percent, peer_count
      FROM skynet.node_metrics
      WHERE node_id = $1
      ORDER BY collected_at DESC
      LIMIT 1
    `, [nodeId]);

    const metrics = metricsResult.rows[0];
    if (!metrics) return;

    // #219 — column names had drifted (rule_type/enabled/threshold are leftover
    // half-renames). Canonical schema uses condition_type / is_active /
    // threshold_value, and the check constraint accepts
    // disk_usage|cpu_usage|peer_count (not disk_full|high_cpu|low_peers).
    const rulesResult = await client.query(`
      SELECT * FROM skynet.alert_rules
      WHERE is_active = true
        AND condition_type IN ('disk_usage', 'cpu_usage', 'peer_count')
        AND (node_id IS NULL OR node_id = $1)
    `, [nodeId]);

    const nodeResult = await client.query(`
      SELECT name FROM skynet.nodes WHERE id = $1
    `, [nodeId]);
    const nodeName = nodeResult.rows[0]?.name || nodeId;

    for (const rule of rulesResult.rows) {
      let breached = false;
      const threshold = Number(rule.threshold_value);
      switch (rule.condition_type) {
        case 'disk_usage':
          breached = metrics.disk_percent > (threshold || 90);
          break;
        case 'cpu_usage':
          breached = metrics.cpu_percent > (threshold || 95);
          break;
        case 'peer_count':
          breached = metrics.peer_count < (threshold || 2);
          break;
      }

      if (!breached) continue;

      const cooldown = rule.duration_minutes || 30;
      const recent = await client.query(`
        SELECT id FROM skynet.alerts
        WHERE rule_id = $1 AND node_id = $2
          AND status != 'resolved'
          AND triggered_at > NOW() - INTERVAL '${cooldown} minutes'
      `, [rule.id, nodeId]);

      if (recent.rows.length === 0) {
        await client.query(`
          INSERT INTO skynet.alerts (rule_id, node_id, node_name, severity, title, message)
          VALUES ($1, $2, $3, $4, $5, $6)
        `, [
          rule.id,
          nodeId,
          nodeName,
          rule.severity || 'warning',
          `${rule.name}: ${nodeName}`,
          `${rule.condition_type} threshold (${threshold}) breached on ${nodeName}`,
        ]);
      }
    }
  } catch (err) {
    console.error('evaluateAlertsAsync error:', err);
  }
}
