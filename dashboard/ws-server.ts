// Standalone WebSocket server for XDCNetOwn Dashboard
// Run with: npx tsx ws-server.ts

import WebSocket, { WebSocketServer } from 'ws';
import { Pool } from 'pg';
import { verify } from 'jsonwebtoken';
import { safeForLog } from './lib/logger';

// =============================================================================
// Configuration
// =============================================================================

const WS_PORT = parseInt(process.env.WS_PORT || '3006');
const DATABASE_URL = process.env.DATABASE_URL;
const JWT_SECRET = process.env.JWT_SECRET || process.env.API_KEYS?.split(',')[0] || 'dev-secret-change-in-production';
const WS_AUTH_REQUIRED = process.env.WS_AUTH_REQUIRED !== 'false'; // Default to true

// Hardening knobs (all overridable via env)
const WS_MAX_CONNECTIONS = parseInt(process.env.WS_MAX_CONNECTIONS || '500');
const PING_INTERVAL_MS    = parseInt(process.env.WS_PING_INTERVAL_MS  || '30000'); // 30 s
const PONG_TIMEOUT_MS     = parseInt(process.env.WS_PONG_TIMEOUT_MS   || '10000'); // 10 s after ping
const IDLE_SWEEP_MS       = parseInt(process.env.WS_IDLE_SWEEP_MS     || '60000'); // 60 s sweep
const IDLE_TIMEOUT_MS     = parseInt(process.env.WS_IDLE_TIMEOUT_MS   || '300000'); // 5 min idle
const BACKPRESSURE_WARN   = parseInt(process.env.WS_BACKPRESSURE_WARN || String(1 * 1024 * 1024));  // 1 MB
const BACKPRESSURE_KILL   = parseInt(process.env.WS_BACKPRESSURE_KILL || String(4 * 1024 * 1024));  // 4 MB

if (!DATABASE_URL) {
  process.stderr.write(JSON.stringify({
    timestamp: new Date().toISOString(), level: 'fatal',
    service: 'skynet-ws', message: 'DATABASE_URL environment variable is required',
  }) + '\n');
  process.exit(1);
}

const DB_URL: string = DATABASE_URL;

// =============================================================================
// Structured logging (JSON-lines, matching dashboard Sprint 7 Day 4 format)
// =============================================================================

type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'fatal';

function jsonLog(level: LogLevel, message: string, context?: Record<string, unknown>): void {
  const entry: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    level,
    service: 'skynet-ws',
    message,
    ...context,
  };
  process.stdout.write(JSON.stringify(entry) + '\n');
}

// =============================================================================
// Extended socket type
// =============================================================================

interface HardenedWebSocket extends WebSocket {
  // Auth
  isAuthenticated: boolean;
  userId?: string;
  nodeId?: string;
  // Heartbeat
  pingTimer?: NodeJS.Timeout;
  pongDeadline?: NodeJS.Timeout;
  // Idle tracking
  lastActivityAt: number;
  // Connection tracking
  connectedAt: number;
  remoteIp: string;
}

// =============================================================================
// Database pool
// =============================================================================

const pool = new Pool({
  connectionString: DB_URL,
  max: 5,
  idleTimeoutMillis: 30000,
});

// =============================================================================
// Per-client state
// =============================================================================

const clientSubscriptions = new Map<WebSocket, Set<string>>();
const authenticatedClients = new WeakSet<WebSocket>();

// =============================================================================
// Data query helpers
// =============================================================================

async function dbQuery(text: string, params?: unknown[]): Promise<{ rows: unknown[] }> {
  const client = await pool.connect();
  try {
    return await client.query(text, params);
  } finally {
    client.release();
  }
}

async function getLatestMetrics(): Promise<unknown[]> {
  try {
    const result = await dbQuery(`
      SELECT DISTINCT ON (node_id)
        node_id, block_height, sync_percent, peer_count, cpu_percent,
        memory_percent, disk_percent, tx_pool_pending, tx_pool_queued,
        gas_price, tps, rpc_latency_ms, is_syncing, client_version, coinbase,
        collected_at
      FROM skynet.node_metrics
      ORDER BY node_id, collected_at DESC
    `);
    return result.rows;
  } catch {
    return [];
  }
}

async function getActiveIncidents(): Promise<unknown[]> {
  try {
    const result = await dbQuery(`
      SELECT i.*, n.name as node_name
      FROM skynet.incidents i
      JOIN skynet.nodes n ON i.node_id = n.id
      WHERE i.status = 'active'
      ORDER BY i.detected_at DESC
      LIMIT 50
    `);
    return result.rows;
  } catch {
    return [];
  }
}

async function getPeersOverview(): Promise<{
  totalPeers: number;
  byCountry: Record<string, number>;
  byDirection: { inbound: number; outbound: number };
}> {
  try {
    const result = await dbQuery(`
      WITH latest_peers AS (
        SELECT DISTINCT ON (peer_enode)
          peer_enode, remote_ip, country, direction
        FROM skynet.peer_snapshots
        WHERE collected_at > NOW() - INTERVAL '10 minutes'
        ORDER BY peer_enode, collected_at DESC
      )
      SELECT
        COUNT(*) as total_peers,
        COUNT(*) FILTER (WHERE direction = 'inbound') as inbound,
        COUNT(*) FILTER (WHERE direction = 'outbound') as outbound
      FROM latest_peers
    `);
    const row = (result.rows[0] as Record<string, string>) || {};
    return {
      totalPeers: parseInt(row.total_peers || '0'),
      byCountry: {},
      byDirection: {
        inbound: parseInt(row.inbound || '0'),
        outbound: parseInt(row.outbound || '0'),
      },
    };
  } catch {
    return { totalPeers: 0, byCountry: {}, byDirection: { inbound: 0, outbound: 0 } };
  }
}

async function getLatestHealth(): Promise<unknown | null> {
  try {
    const result = await dbQuery(`
      SELECT * FROM skynet.network_health
      ORDER BY collected_at DESC
      LIMIT 1
    `);
    return result.rows[0] || null;
  } catch {
    return null;
  }
}

// =============================================================================
// Consensus war-room channel (operators)
// =============================================================================

interface ConsensusSnapshot {
  blockNumber: number | null;
  epoch: number | null;
  blocksInEpoch: number | null;
  qcValid: boolean | null;
  qcSignatures: number | null;
  voteParticipationPercent: number | null;
  gapBlockDetected: boolean;
}

const CONSENSUS_EPOCH_LENGTH = 900;

async function getConsensusSnapshot(): Promise<ConsensusSnapshot> {
  const empty: ConsensusSnapshot = {
    blockNumber: null,
    epoch: null,
    blocksInEpoch: null,
    qcValid: null,
    qcSignatures: null,
    voteParticipationPercent: null,
    gapBlockDetected: false,
  };
  try {
    const result = await dbQuery(`
      SELECT block_height, consensus_epoch, qc_valid, qc_signatures,
             vote_participation_percent, gap_block_detected
      FROM skynet.node_metrics
      WHERE block_height = (
        SELECT MAX(block_height) FROM skynet.node_metrics
        WHERE block_height IS NOT NULL AND collected_at > NOW() - INTERVAL '2 minutes'
      )
      ORDER BY collected_at DESC
      LIMIT 1
    `);
    const row = result.rows[0] as Record<string, unknown> | undefined;
    if (!row || row.block_height === null || row.block_height === undefined) return empty;
    const block = Number(row.block_height);
    return {
      blockNumber: block,
      epoch: (row.consensus_epoch as number | null) ?? Math.floor(block / CONSENSUS_EPOCH_LENGTH),
      blocksInEpoch: block % CONSENSUS_EPOCH_LENGTH,
      qcValid: (row.qc_valid as boolean | null) ?? null,
      qcSignatures: (row.qc_signatures as number | null) ?? null,
      voteParticipationPercent: (row.vote_participation_percent as number | null) ?? null,
      gapBlockDetected: (row.gap_block_detected as boolean | null) ?? false,
    };
  } catch {
    return empty;
  }
}

let lastConsensusKey = '';

async function broadcastConsensusIfChanged(wss: WebSocketServer): Promise<void> {
  const snap = await getConsensusSnapshot();
  if (snap.blockNumber === null) return;
  const key = `${snap.blockNumber}:${snap.qcValid}:${snap.gapBlockDetected}:${snap.voteParticipationPercent}`;
  if (key === lastConsensusKey) return;
  lastConsensusKey = key;
  broadcastToChannel(wss, 'consensus', snap);
}

// =============================================================================
// Backpressure-aware broadcast
// =============================================================================

interface BroadcastMessage {
  type: 'metrics' | 'incidents' | 'peers' | 'health' | 'consensus' | 'error' | 'ack' | 'auth_required' | 'auth_success';
  data: unknown;
  timestamp: string;
}

function broadcastToChannel(wss: WebSocketServer, channel: string, data: unknown): void {
  const message: BroadcastMessage = {
    type: channel as BroadcastMessage['type'],
    data,
    timestamp: new Date().toISOString(),
  };
  const messageStr = JSON.stringify(message);

  wss.clients.forEach((socket) => {
    const ws = socket as HardenedWebSocket;
    if (ws.readyState !== WebSocket.OPEN) return;

    const subs = clientSubscriptions.get(ws);
    if (!subs?.has(channel) && !subs?.has('all')) return;

    // --- Primitive 4: Backpressure ---
    const buffered = ws.bufferedAmount;
    if (buffered > BACKPRESSURE_KILL) {
      jsonLog('warn', 'ws_backpressure_kill', {
        remoteIp: safeForLog(ws.remoteIp),
        bufferedBytes: buffered,
        threshold: BACKPRESSURE_KILL,
      });
      ws.terminate();
      return;
    }
    if (buffered > BACKPRESSURE_WARN) {
      jsonLog('warn', 'ws_backpressure_skip', {
        remoteIp: safeForLog(ws.remoteIp),
        bufferedBytes: buffered,
        threshold: BACKPRESSURE_WARN,
      });
      return; // skip this client, don't block the loop
    }

    ws.send(messageStr);
  });
}

async function broadcastUpdates(wss: WebSocketServer): Promise<void> {
  try {
    const [metrics, incidents, peers, health] = await Promise.all([
      getLatestMetrics(),
      getActiveIncidents(),
      getPeersOverview(),
      getLatestHealth(),
    ]);
    broadcastToChannel(wss, 'metrics',   { nodes: (metrics as unknown[]).length, data: metrics });
    broadcastToChannel(wss, 'incidents', { count: (incidents as unknown[]).length, data: incidents });
    broadcastToChannel(wss, 'peers',   peers);
    broadcastToChannel(wss, 'health',  health);
  } catch (error) {
    jsonLog('error', 'ws_broadcast_error', {
      stack: safeForLog(error instanceof Error ? error.stack : String(error)),
    });
  }
}

// =============================================================================
// Authentication
// =============================================================================

interface AuthenticatedWebSocket extends WebSocket {
  userId?: string;
  nodeId?: string;
  isAuthenticated: boolean;
}

function authenticateClient(token: string): { valid: boolean; userId?: string; nodeId?: string } {
  try {
    const apiKeys = process.env.API_KEYS?.split(',') || [];
    if (apiKeys.includes(token)) {
      return { valid: true, userId: 'api-key-user' };
    }
    const decoded = verify(token, JWT_SECRET) as { userId?: string; nodeId?: string };
    return { valid: true, ...decoded };
  } catch {
    return { valid: false };
  }
}

// =============================================================================
// Message handler
// =============================================================================

function handleClientMessage(ws: HardenedWebSocket, message: string): void {
  // Primitive 3: update idle timestamp on every incoming message
  ws.lastActivityAt = Date.now();

  try {
    const data = JSON.parse(message);

    switch (data.type) {
      case 'auth': {
        if (!data.token) {
          ws.send(JSON.stringify({
            type: 'error',
            data: { message: 'Token required' },
            timestamp: new Date().toISOString(),
          }));
          return;
        }
        const auth = authenticateClient(data.token);
        if (!auth.valid) {
          ws.send(JSON.stringify({
            type: 'error',
            data: { message: 'Invalid token' },
            timestamp: new Date().toISOString(),
          }));
          ws.close(1008, 'Invalid token');
          return;
        }
        ws.isAuthenticated = true;
        ws.userId = auth.userId;
        ws.nodeId = auth.nodeId;
        authenticatedClients.add(ws);
        ws.send(JSON.stringify({
          type: 'auth_success',
          data: { userId: auth.userId },
          timestamp: new Date().toISOString(),
        }));
        break;
      }

      case 'subscribe': {
        if (WS_AUTH_REQUIRED && !ws.isAuthenticated) {
          ws.send(JSON.stringify({
            type: 'auth_required',
            data: { message: 'Authentication required' },
            timestamp: new Date().toISOString(),
          }));
          return;
        }
        const subs = clientSubscriptions.get(ws) || new Set<string>();
        (data.channels as string[] | undefined)?.forEach((ch) => subs.add(ch));
        clientSubscriptions.set(ws, subs);
        ws.send(JSON.stringify({
          type: 'ack',
          data: { subscribed: Array.from(subs) },
          timestamp: new Date().toISOString(),
        }));
        // Push current consensus state immediately so new subscribers don't
        // wait for the next on-chain change (blocks are ~2s, but a quiet
        // network or static window would otherwise send nothing).
        if (subs.has('consensus') || subs.has('all')) {
          getConsensusSnapshot()
            .then((snap) => {
              if (snap.blockNumber !== null && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({
                  type: 'consensus',
                  data: snap,
                  timestamp: new Date().toISOString(),
                }));
              }
            })
            .catch(() => { /* snapshot is best-effort */ });
        }
        break;
      }

      case 'unsubscribe': {
        const subs = clientSubscriptions.get(ws);
        (data.channels as string[] | undefined)?.forEach((ch) => subs?.delete(ch));
        break;
      }

      case 'action': {
        if (WS_AUTH_REQUIRED && !ws.isAuthenticated) {
          ws.send(JSON.stringify({
            type: 'auth_required',
            data: { message: 'Authentication required for actions' },
            timestamp: new Date().toISOString(),
          }));
          return;
        }
        jsonLog('info', 'ws_action_received', {
          action: safeForLog(data.action),
          userId: safeForLog(ws.userId),
        });
        ws.send(JSON.stringify({
          type: 'ack',
          data: { action: data.action, status: 'queued' },
          timestamp: new Date().toISOString(),
        }));
        break;
      }

      default:
        ws.send(JSON.stringify({
          type: 'error',
          data: { message: 'Unknown message type' },
          timestamp: new Date().toISOString(),
        }));
    }
  } catch {
    ws.send(JSON.stringify({
      type: 'error',
      data: { message: 'Invalid message format' },
      timestamp: new Date().toISOString(),
    }));
  }
}

// =============================================================================
// Heartbeat helpers
// =============================================================================

function scheduleNextPing(ws: HardenedWebSocket): void {
  ws.pingTimer = setTimeout(() => {
    if (ws.readyState !== WebSocket.OPEN) return;

    ws.ping();

    // Arm the pong deadline
    ws.pongDeadline = setTimeout(() => {
      jsonLog('warn', 'ws_pong_timeout', {
        remoteIp: safeForLog(ws.remoteIp),
        pongTimeoutMs: PONG_TIMEOUT_MS,
      });
      ws.terminate(); // close code 4001 is set in the terminate path via close event
    }, PONG_TIMEOUT_MS);
  }, PING_INTERVAL_MS);
}

function clearHeartbeat(ws: HardenedWebSocket): void {
  if (ws.pingTimer)    clearTimeout(ws.pingTimer);
  if (ws.pongDeadline) clearTimeout(ws.pongDeadline);
}

// =============================================================================
// Main
// =============================================================================

function main(): void {
  const wss = new WebSocketServer({ port: WS_PORT });

  // --- Primitive 1: Heartbeat ---
  // Each connection manages its own ping/pong cycle (self-rescheduling timer)
  // so the server is not blocked by a single setInterval sweep.

  // --- Primitive 3: Idle sweep ---
  const idleSweep = setInterval(() => {
    const now = Date.now();
    wss.clients.forEach((socket) => {
      const ws = socket as HardenedWebSocket;
      if (ws.readyState !== WebSocket.OPEN) return;
      const idleMs = now - ws.lastActivityAt;
      if (idleMs > IDLE_TIMEOUT_MS) {
        jsonLog('info', 'ws_idle_close', {
          remoteIp: safeForLog(ws.remoteIp),
          idleSeconds: Math.round(idleMs / 1000),
        });
        ws.close(1000, 'Idle timeout');
      }
    });
  }, IDLE_SWEEP_MS);

  wss.on('connection', (socket, req) => {
    const ws = socket as HardenedWebSocket;

    // --- Primitive 2: Connection cap ---
    if (wss.clients.size > WS_MAX_CONNECTIONS) {
      jsonLog('warn', 'ws_conn_cap_exceeded', {
        maxConnections: WS_MAX_CONNECTIONS,
        current: wss.clients.size,
      });
      ws.close(1013, 'Server at capacity — retry later');
      return;
    }

    const remoteIp =
      (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim() ||
      req.socket.remoteAddress ||
      'unknown';

    ws.remoteIp        = remoteIp;
    ws.isAuthenticated = false;
    ws.connectedAt     = Date.now();
    ws.lastActivityAt  = Date.now();

    // Default subscriptions
    clientSubscriptions.set(ws, new Set(['metrics', 'incidents', 'peers', 'health']));

    // Primitive 5: structured open log
    jsonLog('info', 'ws_connected', {
      remoteIp: safeForLog(remoteIp),
      activeConnections: wss.clients.size,
    });

    if (WS_AUTH_REQUIRED) {
      ws.send(JSON.stringify({
        type: 'auth_required',
        data: { message: 'Please authenticate with { type: "auth", token: "your-token" }' },
        timestamp: new Date().toISOString(),
      }));
    }

    // Primitive 1: arm heartbeat for this client
    scheduleNextPing(ws);

    ws.on('pong', () => {
      // Pong received — cancel the kill deadline, reschedule next ping
      if (ws.pongDeadline) {
        clearTimeout(ws.pongDeadline);
        ws.pongDeadline = undefined;
      }
      ws.lastActivityAt = Date.now(); // pong also counts as activity
      scheduleNextPing(ws);
    });

    ws.on('message', (message) => {
      handleClientMessage(ws, message.toString());
    });

    ws.on('close', (code, reason) => {
      clearHeartbeat(ws);
      clientSubscriptions.delete(ws);
      authenticatedClients.delete(ws);
      const durationSeconds = Math.round((Date.now() - ws.connectedAt) / 1000);
      // Primitive 5: structured close log
      jsonLog('info', 'ws_disconnected', {
        remoteIp: safeForLog(ws.remoteIp),
        code,
        reason: safeForLog(reason?.toString()),
        duration_seconds: durationSeconds,
        activeConnections: wss.clients.size,
      });
    });

    ws.on('error', (error) => {
      clearHeartbeat(ws);
      clientSubscriptions.delete(ws);
      authenticatedClients.delete(ws);
      // Primitive 5: structured error log
      jsonLog('error', 'ws_client_error', {
        remoteIp: safeForLog(ws.remoteIp),
        stack: safeForLog(error instanceof Error ? error.stack : String(error)),
      });
    });

    if (!WS_AUTH_REQUIRED) {
      broadcastUpdates(wss).catch((err) =>
        jsonLog('error', 'ws_initial_broadcast_error', {
          stack: safeForLog(err instanceof Error ? err.stack : String(err)),
        })
      );
    }
  });

  // Periodic broadcasts every 10 seconds
  setInterval(() => {
    broadcastUpdates(wss).catch((err) =>
      jsonLog('error', 'ws_broadcast_error', {
        stack: safeForLog(err instanceof Error ? err.stack : String(err)),
      })
    );
  }, 10000);

  // Consensus war-room channel every 2 seconds (matches XDC block time)
  setInterval(() => {
    broadcastConsensusIfChanged(wss).catch((err) =>
      jsonLog('error', 'ws_consensus_broadcast_error', {
        stack: safeForLog(err instanceof Error ? err.stack : String(err)),
      })
    );
  }, 2000);

  jsonLog('info', 'ws_server_started', {
    port: WS_PORT,
    maxConnections: WS_MAX_CONNECTIONS,
    pingIntervalMs: PING_INTERVAL_MS,
    pongTimeoutMs: PONG_TIMEOUT_MS,
    idleSweepMs: IDLE_SWEEP_MS,
    idleTimeoutMs: IDLE_TIMEOUT_MS,
    backpressureWarnBytes: BACKPRESSURE_WARN,
    backpressureKillBytes: BACKPRESSURE_KILL,
    authRequired: WS_AUTH_REQUIRED,
    db: DB_URL.replace(/:[^:@]+@/, ':***@'),
  });

  // Graceful shutdown
  const shutdown = (signal: string) => {
    jsonLog('info', 'ws_shutdown', { signal });
    clearInterval(idleSweep);
    wss.clients.forEach((s) => {
      clearHeartbeat(s as HardenedWebSocket);
      s.close(1001, 'Server shutting down');
    });
    wss.close(() => {
      pool.end().then(() => process.exit(0)).catch(() => process.exit(1));
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT',  () => shutdown('SIGINT'));
}

main();
