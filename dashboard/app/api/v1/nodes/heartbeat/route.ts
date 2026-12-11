import { ownCoinbase } from '@/lib/ethstats-ingest';
import { V1_BULK_HEARTBEAT_LATEST_SQL, V1_INSERT_BULK_HEARTBEAT_SQL } from '@/lib/db/queries/node-metrics';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getPool } from '@/lib/db/pool';
import { withTransaction } from '@/lib/db';
import { broadcastNewBlock, broadcastNodeStatus } from '@/lib/websocket';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, forbiddenResponse } from '@/lib/auth';
import { denylistRejection, signatureRejection } from '@/lib/ingest/request-guard';
import { safeForLog } from '@/lib/logger';
import { parseClient } from '@/lib/clients';
import { isVersionMinorsBehind, latestVersionsByKey } from '@/lib/client-adoption';
import { chainIdForNetwork } from '@/lib/chain-id';
import { getChainConfig } from '@/lib/chains';
import { configDriftSchema, recordConfigDrift } from '@/lib/config-drift';
import { normalizeHeartbeatBody } from '@/lib/heartbeat-normalize';
import { startSpan } from '@/lib/otel';
import { computeClockOffsetMs } from '@/lib/clock-skew';
import { parseHostHealth } from '@/lib/host-health';
import { insertHostHealth } from '@/lib/db/queries/host-health';
import { parseBlockPerf } from '@/lib/block-perf';
import { insertExecMetrics } from '@/lib/db/queries/node-exec-metrics';

// Zod schema for heartbeat request body — validates at the API boundary (#164)
const HeartbeatSchema = z.object({
  nodeId: z.string().uuid({ message: 'nodeId must be a valid UUID' }),
  blockHeight: z.number().int().nonnegative().optional().default(0),
  peerCount: z.number().int().nonnegative().optional().default(0),
  // #544: accept arbitrary network names so private/random chains can heartbeat.
  network: z.string().optional().default('mainnet'),
  // isSyncing / syncing — both field names supported for legacy compat
  syncing: z.boolean().optional(),
  isSyncing: z.boolean().optional(),
  clientType: z.string().optional(),
  clientVersion: z.string().optional(),
  nodeType: z.string().optional(),
  coinbase: z.string().optional(),
  ipv4: z.string().optional(),
  chainId: z.union([z.string(), z.number()]).optional(),
  genesisHash: z.string().optional(),
  healthScore: z.number().optional(),
  rpcLatencyMs: z.number().optional(),
  syncProgress: z.number().optional(),
  gasPrice: z.string().optional(),
  dockerImage: z.string().optional(),
  // #1149: node-reported wall clock (agents send `timestamp`) and an optional
  // agent-measured offset. Both are validated in lib/clock-skew.ts; an invalid
  // value only drops the offset, never the heartbeat.
  timestamp: z.string().max(64).optional(),
  sent_at: z.string().max(64).optional(),
  replay: z.boolean().optional(),
  clockOffsetMs: z.unknown().optional(),
  clock_offset_ms: z.unknown().optional(),
  system: z.object({
    cpuPercent: z.number().optional(),
    memoryPercent: z.number().optional(),
    diskPercent: z.number().optional(),
    diskUsedGb: z.number().optional(),
    diskTotalGb: z.number().optional(),
    // #699: host I/O & bandwidth rates from the gopsutil-based Agent v2
    diskReadBps: z.number().optional(),
    diskWriteBps: z.number().optional(),
    diskIops: z.number().optional(),
    netRxBps: z.number().optional(),
    netTxBps: z.number().optional(),
  }).optional(),
  cpuPercent: z.number().optional(),
  memoryPercent: z.number().optional(),
  diskPercent: z.number().optional(),
  txPool: z.object({
    pending: z.number().optional(),
    queued: z.number().optional(),
  }).optional(),
  consensus: z.object({
    epoch: z.number().optional(),
    round: z.number().optional(),
    v2Active: z.boolean().optional(),
    epochProgress: z.number().optional(),
    chainId: z.union([z.string(), z.number()]).optional(),
  }).optional(),
  os: z.object({
    type: z.string().optional(),
    release: z.string().optional(),
    arch: z.string().optional(),
    kernel: z.string().optional(),
    virtual: z.boolean().optional(),
  }).optional(),
  security: z.object({
    score: z.number().optional(),
  }).optional(),
  database: z.object({
    engine: z.string().optional(),
    totalSize: z.number().optional(),
    chaindata: z.number().optional(),
    ancient: z.number().optional(),
    state: z.number().optional(),
  }).optional(),
  // #474: per-client heads for the fleet-wide multi-client divergence
  // watchdog. Nodes running several clients side-by-side report each
  // client's head here; rows are upserted into skynet.node_client_heads
  // (migration 155) and compared by ClientHeadDivergenceDetector.
  clients: z.array(z.object({
    clientType: z.string().min(1).max(50),
    clientVersion: z.string().max(200).optional(),
    blockHeight: z.number().int().nonnegative(),
    blockHash: z.string().max(66).optional(),
    syncing: z.boolean().optional(),
  })).max(8).optional(),
  // #730: effective-vs-baseline config drift report from the agent
  // (agent/drift.go). Accepted under both the camelCase key and the Go
  // agent's native snake_case key; rows are upserted into
  // skynet.node_config_drift (migration 181) and divergence fires a deduped
  // 'config_drift' alert.
  configDrift: configDriftSchema.optional(),
  config_drift: configDriftSchema.optional(),
  // #1170/#1179-#1184: agent host-health block. Validated and clamped by
  // parseHostHealth (lib/host-health.ts), which never throws, so a malformed
  // field cannot reject the heartbeat.
  hostHealth: z.unknown().optional(),
  host_health: z.unknown().optional(),
  // #1174: sampled block-import timings parsed from client logs; validated
  // by parseBlockPerf, which never throws.
  block_perf: z.unknown().optional(),
});

type HeartbeatBody = z.infer<typeof HeartbeatSchema>;

// #818: shared connection-pool singleton (lib/db/pool.ts) instead of a
// dedicated ad-hoc pool. This route is the highest-traffic write path in the
// app (every agent heartbeats every ~30s) and was one of 17 API route files
// that each instantiated their own pg pool at the implicit default max of 10
// — together capable of ~170 connections against a 100-connection Postgres
// limit, which is what caused the "sorry, too many clients already" errors
// in production.
//
// #806: POST's own writes now go through withTransaction() (@/lib/db), which
// draws from this same shared pool internally — `pool` itself is only used
// directly below by evaluateAlertsAsync()/loadLatestClientVersions(), each of
// which acquires (and releases) its own connection strictly after POST's
// transaction has already committed and released its connection.
// #1149: newest node-reported timestamp per node (replay / out-of-order guard)
const lastReportedAt = new Map<string, number>();

const pool = getPool();

/**
 * #1134: continue the agent's trace (W3C traceparent) around the heartbeat
 * handler. startSpan() is a shared no-op unless OTEL_EXPORTER_OTLP_ENDPOINT is
 * set. ingest-tracing trace ids are 32-hex like OTel ids, so the span's trace
 * id is attached as skynet.ingest_trace_id to join the two views.
 */
export async function POST(request: NextRequest) {
  const span = startSpan('heartbeat.ingest', {
    parent: request.headers.get('traceparent'),
    attributes: { 'http.route': '/api/v1/nodes/heartbeat' },
  });
  span.setAttribute('skynet.ingest_trace_id', span.context.traceId);
  try {
    const res = await handleHeartbeat(request);
    span.setAttribute('http.status_code', res.status);
    if (res.status >= 500) span.setError(`status ${res.status}`);
    return res;
  } catch (err) {
    span.setError(err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    span.end();
  }
}

async function handleHeartbeat(request: NextRequest) {
  // #1141: denylist before auth/parse.
  const denied = await denylistRejection(request);
  if (denied) return denied;

  // #270 / #275: Require authentication on all heartbeat writes.
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    console.warn('[heartbeat] Auth fail:', auth.error, '| ip:', request.headers.get('x-forwarded-for') ?? 'unknown');
    return authFailureResponse(auth);
  }
  // #1141 node-id rule + #1152 opt-in HMAC signature, both before the body is parsed.
  const deniedNode = auth.nodeId ? await denylistRejection(request, auth.nodeId) : null;
  if (deniedNode) return deniedNode;
  const badSig = await signatureRejection(request);
  if (badSig) return badSig;

  try {
    // Issue #38 / #164: parse JSON and validate via zod schema
    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch (parseError: unknown) {
      const msg = parseError instanceof Error ? parseError.message : 'unknown parse error';
      console.error('[heartbeat] JSON parse error from', request.headers.get('x-forwarded-for') ?? 'unknown', ':', msg);
      return NextResponse.json(
        { success: false, error: 'Invalid JSON body', detail: msg },
        { status: 400 }
      );
    }

    // #772: the Go agent posts a flat snake_case body (node_id, cpu_pct,
    // disk_iops, os: "linux"). Reconcile it to the canonical nested camelCase
    // shape before validating, otherwise `nodeId` is missing and the whole
    // #699 host-I/O metric family is silently dropped.
    const parsed = HeartbeatSchema.safeParse(normalizeHeartbeatBody(rawBody));
    if (!parsed.success) {
      return NextResponse.json(
        { success: false, error: 'Validation failed', details: parsed.error.errors },
        { status: 400 }
      );
    }

    const body: HeartbeatBody = parsed.data;

    // Support both official agent format and legacy format
    const nodeId      = body.nodeId;
    const blockHeight = body.blockHeight ?? 0;
    const peerCount   = body.peerCount ?? 0;
    let network       = body.network ?? 'mainnet';
    const isSyncing   = body.syncing ?? body.isSyncing ?? false;

    // Issue #32 — Client type auto-detection from RPC fingerprint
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
    const cpuPct     = sys.cpuPercent    ?? body.cpuPercent    ?? 0;
    const memPct     = sys.memoryPercent ?? body.memoryPercent ?? 0;
    const diskPct    = sys.diskPercent   ?? body.diskPercent   ?? 0;
    const diskUsed   = sys.diskUsedGb   ?? 0;
    const diskTotal  = sys.diskTotalGb  ?? 0;
    // #699: host I/O & bandwidth rates (NULL when the agent doesn't report them)
    const diskReadBps  = sys.diskReadBps  ?? null;
    const diskWriteBps = sys.diskWriteBps ?? null;
    const diskIops     = sys.diskIops     ?? null;
    const netRxBps     = sys.netRxBps     ?? null;
    const netTxBps     = sys.netTxBps     ?? null;
    // #1207: an unreported txpool is NULL (unmeasured), never a fabricated 0.
    const txPending  = body.txPool?.pending ?? null;
    const txQueued   = body.txPool?.queued  ?? null;
    const gasPrice   = body.gasPrice ? parseInt(body.gasPrice, 16) || 0 : 0;
    const rpcLatency = body.rpcLatencyMs ?? 0;
    const syncPct    = body.syncProgress ?? null;
    const coinbase   = ownCoinbase(body.coinbase) ?? null; // zero address = no coinbase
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
    // #1149: null when neither source yields a finite offset within +-1 day.
    // Spooled replays (replay flag) and stale/out-of-order timestamps give null.
    const lastReportedMs = lastReportedAt.get(nodeId) ?? null;
    const clockOffsetMs = computeClockOffsetMs(
      {
        clockOffsetMs: body.clockOffsetMs ?? body.clock_offset_ms,
        sentAt: body.sent_at,
        reportedAt: body.timestamp,
        replay: body.replay,
        lastReportedMs,
      },
      Date.now()
    );
    const tsMs = body.timestamp ? Date.parse(body.timestamp) : NaN;
    if (Number.isFinite(tsMs) && (lastReportedMs == null || tsMs > lastReportedMs)) {
      // ponytail: per-process map; a multi-instance deployment sees each node's own ordering only
      if (lastReportedAt.size > 5000) lastReportedAt.clear();
      lastReportedAt.set(nodeId, tsMs);
    }

    // Consensus fields. #835: consensus_epoch (and this whole `consensus`
    // sub-object) is vestigial in practice — no agent in the fleet computes
    // or sends it (agent/main.go has zero epoch/consensus references), so
    // node_metrics.consensus_epoch has been NULL in all 4.7M+ rows since
    // inception. Consumers that need "the current epoch" now read
    // lib/consensus-epoch.ts (sourced from skynet.masternode_snapshots,
    // which #811 gave a real writer) instead of this column. Left wired
    // here rather than removed: it's a harmless no-op today, dropping the
    // column is a migration (out of scope for this change), and a future
    // sender that does populate `consensus.epoch` would still land here
    // without further changes — it just wouldn't be read as authoritative
    // by the routes this fix touched.
    const consensus      = body.consensus ?? {};
    const consensusEpoch = consensus.epoch        ?? null;
    const consensusRound = consensus.round        ?? null;
    const consensusV2    = consensus.v2Active     ?? false;
    const epochProgress  = consensus.epochProgress ?? null;
    // #544: explicit chainId wins; fall back to consensus.chainId, then try to
    // map the reported network name (including numeric strings like "9821720740").
    const chainId = body.chainId ?? consensus.chainId ?? chainIdForNetwork(network) ?? null;

    // For known/random chains, prefer a canonical network label derived from the
    // chain id. This prevents old agents that send network='unknown' or leave it
    // blank from stamping the wrong network on a node that already has a real
    // chain_id in the DB.
    if (chainId != null) {
      const cfg = getChainConfig(Number(chainId));
      if (network === 'mainnet' || network === 'unknown' || network === '' || network == null) {
        network = cfg.network;
      }
    }

    // Genesis/ChainID verification (Issue #30) — only warn for known mainnet/apothem
    // hashes. Private chains are intentionally not policed here.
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
      }
    }

    // Database metrics (from SkyOne DB collection, ~every 5 min)
    const dbMetrics   = body.database ?? null;
    const dbEngine    = dbMetrics?.engine    ?? null;
    const dbTotal     = dbMetrics?.totalSize ?? null;
    const dbChaindata = dbMetrics?.chaindata ?? null;
    const dbAncient   = dbMetrics?.ancient   ?? null;
    const dbState     = dbMetrics?.state     ?? null;

    // #275: Node-ownership check — a node-specific key must only write its own heartbeat.
    // Master keys (permissions=['*']) bypass this to allow background jobs / ops tooling.
    if (auth.nodeId && !auth.permissions?.includes('*') && auth.nodeId !== nodeId) {
      console.warn('[heartbeat] Auth fail: key node_id mismatch | key_node:', auth.nodeId, '| target_node:', nodeId, '| ip:', request.headers.get('x-forwarded-for') ?? 'unknown');
      return forbiddenResponse('API key does not belong to this node');
    }

    // #806: the node upsert, metrics insert, and every same-cycle write that
    // must be consistent with them run inside one withTransaction() so a
    // mid-sequence failure (dropped connection, an exception in the
    // config-drift/client-heads handling below, etc.) leaves NO partial
    // state — never a node whose last_heartbeat/status say "healthy" while
    // this cycle's node_metrics row is missing, or vice versa.
    //
    // withTransaction() acquires exactly one connection from the shared pool
    // for the lifetime of this callback. The request handler itself does not
    // also call pool.connect() (it used to, which is the bug), so at most
    // one connection is ever checked out for this request at a time.
    //
    // Post-merge fix: a plain JS try/catch around a query does NOT stop a
    // failed statement from aborting the surrounding Postgres transaction —
    // catching the error in JS only stops it from propagating out of this
    // callback. Without a SAVEPOINT, the very next statement on this
    // connection fails with `25P02 current transaction is aborted`, which
    // (a) is not itself caught, so it propagates and rolls back everything,
    // and (b) is not in RETRYABLE_ERROR_CODES, so there's no retry — every
    // heartbeat from a node hitting this is a 500 until it stops sending the
    // triggering field. Truly best-effort sub-steps (config-drift,
    // per-client heads — both may hit a not-yet-migrated table, or a
    // bigint-overflow value from a client) each open their own SAVEPOINT and
    // ROLLBACK TO SAVEPOINT on failure, so a sub-step failure can only ever
    // undo that sub-step's own writes — the transaction itself is never left
    // aborted and every later statement (including COMMIT) still runs.
    await withTransaction(async (client) => {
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
           network        = COALESCE(NULLIF($3, 'unknown'), NULLIF($3, ''), skynet.nodes.network),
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
           chain_id       = COALESCE(EXCLUDED.chain_id, skynet.nodes.chain_id)`,
        [nodeId, nodeId, network, clientType, ipv4, coinbase, blockHeight, peerCount, isSyncing, dockerImg, healthScore, chainId]
      );

      // Insert full metrics row (including DB size columns)
      await client.query(
        V1_INSERT_BULK_HEARTBEAT_SQL,
        [
          nodeId, blockHeight, peerCount, isSyncing, syncPct,
          cpuPct, memPct, diskPct, diskUsed, diskTotal,
          txPending, txQueued, gasPrice, rpcLatency,
          clientType, clientVer, nodeType, coinbase,
          ipv4, osType, osRelease, osArch, kernelVer,
          dbEngine, dbTotal, dbChaindata, dbAncient, dbState,
          consensusEpoch, consensusRound, consensusV2, epochProgress, chainId,
          healthScore,
          diskReadBps, diskWriteBps, diskIops, netRxBps, netTxBps,
          clockOffsetMs,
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

      // #474: persist per-client heads for the multi-client divergence watchdog.
      // Non-fatal — migration 155 may not be applied yet, and a client's
      // blockHeight can legitimately overflow node_client_heads.block_height
      // (bigint) when a client's eth_blockNumber parse goes wrong upstream
      // (blockHeight is only `z.number().int().nonnegative()`, which admits
      // values like 1e19). A SAVEPOINT here means that failure — or any
      // other in this loop — can only roll back this sub-step, never the
      // whole heartbeat cycle.
      if (body.clients && body.clients.length > 0) {
        await client.query('SAVEPOINT sp_client_heads');
        try {
          for (const c of body.clients) {
            await client.query(
              `INSERT INTO skynet.node_client_heads
                 (node_id, client_type, client_version, block_height, block_hash, is_syncing, reported_at)
               VALUES ($1, $2, $3, $4, $5, $6, NOW())
               ON CONFLICT (node_id, client_type) DO UPDATE SET
                 client_version = COALESCE(EXCLUDED.client_version, skynet.node_client_heads.client_version),
                 block_height   = EXCLUDED.block_height,
                 block_hash     = COALESCE(EXCLUDED.block_hash, skynet.node_client_heads.block_hash),
                 is_syncing     = EXCLUDED.is_syncing,
                 reported_at    = NOW()`,
              [
                nodeId,
                c.clientType.toLowerCase(),
                c.clientVersion ?? null,
                c.blockHeight,
                c.blockHash ?? null,
                c.syncing ?? false,
              ]
            );
          }
        } catch (clientHeadsErr: any) {
          await client.query('ROLLBACK TO SAVEPOINT sp_client_heads');
          if (!clientHeadsErr?.message?.includes('does not exist')) {
            console.error('[heartbeat] Failed to persist client heads:', clientHeadsErr?.message);
          }
        }
      }

      // #730: persist the agent's config drift report (latest status + history
      // on change) and fire/resolve the deduped 'config_drift' alert.
      // Non-fatal — migration 181 may not be applied yet, and
      // configDrift.baseline_version can overflow an integer column the same
      // way clients[].blockHeight can above. SAVEPOINT-scoped for the same
      // reason: this sub-step must not be able to abort the cycle.
      const configDrift = body.configDrift ?? body.config_drift;
      if (configDrift) {
        await client.query('SAVEPOINT sp_config_drift');
        try {
          const nameResult = await client.query(
            `SELECT name FROM skynet.nodes WHERE id = $1`,
            [nodeId]
          );
          const nodeName = nameResult.rows[0]?.name || nodeId;
          await recordConfigDrift(
            (text: string, params?: unknown[]) => client.query(text, params),
            nodeId,
            nodeName,
            configDrift
          );
        } catch (driftErr: any) {
          await client.query('ROLLBACK TO SAVEPOINT sp_config_drift');
          if (!driftErr?.message?.includes('does not exist')) {
            console.error('[heartbeat] Failed to persist config drift:', driftErr?.message);
          }
        }
      }

      // #1170/#1179-#1184: persist the agent's host-health block (rate-limited
      // per node). Non-fatal and SAVEPOINT-scoped — migration 265 may not be
      // applied yet, and this must never abort the heartbeat cycle.
      const hostHealth = parseHostHealth(body.hostHealth ?? body.host_health);
      if (hostHealth) {
        await client.query('SAVEPOINT sp_host_health');
        try {
          await insertHostHealth((text: string, params?: unknown[]) => client.query(text, params), nodeId, hostHealth);
        } catch (hhErr: any) {
          await client.query('ROLLBACK TO SAVEPOINT sp_host_health');
          if (!hhErr?.message?.includes('does not exist')) {
            console.error('[heartbeat] Failed to persist host health:', hhErr?.message);
          }
        }
      }

      // #1174: persist sampled block-import timings. Non-fatal, SAVEPOINT-scoped
      // (migration 280 may not be applied yet).
      const blockPerf = parseBlockPerf(body.block_perf);
      if (blockPerf.length > 0) {
        await client.query('SAVEPOINT sp_exec_metrics');
        try {
          await insertExecMetrics((text: string, params?: unknown[]) => client.query(text, params), nodeId, blockPerf);
        } catch (bpErr: any) {
          await client.query('ROLLBACK TO SAVEPOINT sp_exec_metrics');
          if (!bpErr?.message?.includes('does not exist')) {
            console.error('[heartbeat] Failed to persist exec metrics:', bpErr?.message);
          }
        }
      }

      // #1173: first valid authenticated heartbeat activates a pending public
      // registration. SAVEPOINT-scoped: must not abort the cycle if migration 252
      // has not been applied yet.
      await client.query('SAVEPOINT sp_reg_activate');
      try {
        await client.query(
          `UPDATE skynet.nodes SET is_active = true, registration_status = 'approved', updated_at = NOW()
           WHERE id = $1 AND registration_status = 'pending'`,
          [nodeId]
        );
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT sp_reg_activate');
      }

      // #1154: a heartbeat from an auto-archived node restores it; #1155: record
      // the agent-reported VM flag. SAVEPOINT-scoped for pre-275/277 databases.
      await client.query('SAVEPOINT sp_archive_virtual');
      try {
        await client.query(
          `UPDATE skynet.nodes SET archived_at = NULL, is_active = true, updated_at = NOW()
           WHERE id = $1 AND archived_at IS NOT NULL`,
          [nodeId]
        );
        if (typeof body.os?.virtual === 'boolean') {
          await client.query('UPDATE skynet.nodes SET is_virtual = $2 WHERE id = $1', [nodeId, body.os.virtual]);
        }
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT sp_archive_virtual');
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
    });

    // Async alert evaluation — fire-and-forget, don't block heartbeat response
    // Evaluate every 5th heartbeat to reduce DB load (use modulo on timestamp minutes)
    //
    // #818 / #806 — IMPORTANT: evaluateAlertsAsync must NOT be handed the
    // transaction's client. It is fire-and-forget (not awaited) and by this
    // point withTransaction() above has already committed and released its
    // connection back to the pool — evaluateAlertsAsync acquires its own,
    // strictly afterwards, so this request never holds more than one
    // connection at a time. (Sharing a connection across two independent,
    // possibly-concurrent callers was the pre-#818 bug; keeping this a
    // separate acquire-after-commit avoids reintroducing it.)
    const now = new Date();
    if (now.getMinutes() % 5 === 0) {
      evaluateAlertsAsync(nodeId).catch(err =>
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
  }
}

// Lightweight alert evaluation — only checks the node that just sent a heartbeat
//
// #818: acquires its own client from the shared pool rather than accepting
// one from the caller — see the call-site comment in POST() for why sharing
// the request's client here was unsafe.
async function evaluateAlertsAsync(nodeId: string): Promise<void> {
  const client = await pool.connect();
  try {
    // Get latest metrics for this node (client fields feed the
    // stale_client_version rule, issue #490)
    const metricsResult = await client.query(V1_BULK_HEARTBEAT_LATEST_SQL, [nodeId]);

    const metrics = metricsResult.rows[0];
    if (!metrics) return;

    // #219 — column names had drifted (rule_type/enabled/threshold are leftover
    // half-renames). Canonical schema uses condition_type / is_active /
    // threshold_value, and the check constraint accepts
    // disk_usage|cpu_usage|peer_count (not disk_full|high_cpu|low_peers).
    // #490 adds 'stale_client_version' (migration 103).
    const rulesResult = await client.query(`
      SELECT * FROM skynet.alert_rules
      WHERE is_active = true
        AND condition_type IN ('disk_usage', 'cpu_usage', 'peer_count', 'stale_client_version')
        AND (node_id IS NULL OR node_id = $1)
    `, [nodeId]);

    const nodeResult = await client.query(`
      SELECT name FROM skynet.nodes WHERE id = $1
    `, [nodeId]);
    const nodeName = nodeResult.rows[0]?.name || nodeId;

    // Lazily filled on the first stale_client_version rule (issue #490).
    let latestByClientKey: Map<string, string> | null = null;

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
        case 'stale_client_version': {
          // #490: breach when this node's client version is >= threshold
          // (default 2) minor releases behind the latest version of the same
          // client seen on the live fleet. Latest-per-client is computed
          // once per evaluation, only when such a rule exists.
          if (latestByClientKey == null) {
            latestByClientKey = await loadLatestClientVersions(client);
          }
          const parsed = parseClient(metrics.client_version, metrics.client_type);
          breached = isVersionMinorsBehind(
            parsed.version,
            latestByClientKey.get(parsed.key) ?? null,
            threshold || 2
          );
          break;
        }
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
  } finally {
    client.release();
  }
}

/**
 * Latest parseable client version per client key across the live fleet
 * (issue #490) — the "latest seen" baseline for stale_client_version rules.
 */
async function loadLatestClientVersions(client: any): Promise<Map<string, string>> {
  const result = await client.query(`
    SELECT client_type, client_version
    FROM skynet.nodes
    WHERE is_active = true
      AND last_seen >= NOW() - INTERVAL '15 minutes'
      AND client_version IS NOT NULL
  `);
  return latestVersionsByKey(
    result.rows.map((r: any) => ({
      chainId: null,
      clientType: r.client_type ?? null,
      clientVersion: r.client_version ?? null,
    }))
  );
}
