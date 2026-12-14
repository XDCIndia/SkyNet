// Standalone ethstats-compatible WebSocket ingestion server for XDC SkyNet
// Run with: npx tsx ethstats-server.ts
//
// geth nodes connect with:
//   --ethstats nodename:SECRET@skynet.xdcindia.com:443
//
// The nginx `location = /api` block proxies ws(s) traffic to this server
// on port ETHSTATS_PORT (default 3007).  The existing `/api/` prefix block
// continues to serve the Next.js API.

import WebSocket, { WebSocketServer } from 'ws';
import { Pool } from 'pg';
import { IncomingMessage } from 'http';
import {
  parseEnvelope,
  mapHello,
  mapBlock,
  mapStats,
  mapPending,
  mapLatency,
  makeNodePong,
  upsertEthstatsNode,
  type HelloPayload,
  type BlockPayload,
  type StatsPayload,
  type PendingPayload,
  type LatencyPayload,
  type NodePingPayload,
  type EthstatsNodeRecord,
  metricsSignature,
  isChainAllowed,
  shouldPersistBlocks,
  shouldRecordStatsBlock,
} from './lib/ethstats-ingest';
import { resolveHelloAuth } from './lib/ethstats-auth';
import { TokenBucket } from './lib/token-bucket';
import { remoteIpFromRequest } from './lib/remote-ip';
import { recordEthstatsEvent } from './lib/metrics';
import { startMetricsHttpServer } from './lib/metrics-http';

// =============================================================================
// Configuration
// =============================================================================

const ETHSTATS_PORT   = parseInt(process.env.ETHSTATS_PORT || '3007');
const DATABASE_URL    = process.env.DATABASE_URL;
const SECRETS_RAW     = process.env.ETHSTATS_WS_SECRET || '';
// DEPRECATED: primus ping frames are no longer sent to authenticated clients.
// reth ethstats clients don't understand the bare "primus::ping::<ts>" string
// frame and disconnect at exactly the ping interval (observed: 73 reconnects
// in 30 min). geth clients keep the session alive with node-ping/node-pong,
// so no server-side application ping is needed. The env knob is still parsed
// so existing deployments (docker-compose ETHSTATS_PING_MS) don't break.
const PRIMUS_PING_MS  = parseInt(process.env.ETHSTATS_PING_MS || '20000');
// #550: 1 MB is generous for any single ethstats event (a full history push is
// the biggest); the previous 15 MB let one connection burn the event loop on
// JSON.parse. DoS resistance comes from the per-connection bucket below.
const MAX_MSG_BYTES   = parseInt(process.env.ETHSTATS_MAX_MSG_BYTES || String(1024 * 1024));
// 2026-12-14: the fleet sat at 200/200 with nodes refused all day; 400 leaves headroom.
const MAX_CONNECTIONS = parseInt(process.env.ETHSTATS_MAX_CONN || '400');
// R9: an unauthenticated socket used to live forever (no ping/pong, no idle
// sweep) — 200 silent TCP connections exhausted the global cap and blacked
// out the whole fleet ('1013 server at capacity'), and the per-connection
// token bucket can't help because a silent socket sends no messages. Two
// bounds: a deadline to complete the hello handshake, and a per-IP
// connection cap so one source can't hold all the slots.
const HELLO_TIMEOUT_MS  = parseInt(process.env.ETHSTATS_HELLO_TIMEOUT_MS || '15000');
// Raised 10 -> 50. Ten was far too tight for the actual deployment shape: XDC
// operators commonly run a whole fleet — masternodes plus RPC and archive
// nodes — behind a single NAT egress IP, and every one of them opens its own
// ethstats socket. The eleventh node onward was refused, so an operator saw
// part of their fleet simply never appear in /stats with no clear reason.
//
// Still bounded: 50 of MAX_CONNECTIONS (200). Unlike the browser-facing
// ws-server, every connection here is authenticated by the shared secret or a
// per-node key, so the per-IP cap is protecting against a misbehaving or
// runaway operator rather than an anonymous abuser — a higher ceiling is the
// right trade. Override per environment with ETHSTATS_MAX_CONN_PER_IP.
const MAX_CONN_PER_IP   = parseInt(process.env.ETHSTATS_MAX_CONN_PER_IP || '50');
// #586: name-squat guard. Ships default-ON (fail-closed): a shared-secret
// hello for a name that holds an active per-node key is refused. The live
// rollout sets ETHSTATS_ENFORCE_KEYED_NAMES=0 until the keyed reporters
// migrate off the shared secret (watch the ethstats_shared_on_keyed_name
// warn log — that IS the migration checklist).
const ENFORCE_KEYED_NAMES = process.env.ETHSTATS_ENFORCE_KEYED_NAMES !== '0';
// #586: full cutover switch — refuse the shared secret for ALL names once
// every reporter (incl. the community fleet, blocked on #479) has a key.
const SHARED_SECRET_DISABLED = process.env.ETHSTATS_DISABLE_SHARED_SECRET === '1';
// Public-tier login: the xone.sh installer sends the word `public` so new
// nodes can report without a shared secret. Default ON; set
// ETHSTATS_PUBLIC_LOGIN=0 to refuse it. A `public` session can only report
// names that hold no per-node key (lib/ethstats-auth.ts).
const PUBLIC_LOGIN_ENABLED = process.env.ETHSTATS_PUBLIC_LOGIN !== '0';
// Per-connection message token bucket (#550): one authed connection used to be
// able to drive unbounded concurrent DB writes against a pool of max:5.
// Legit nodes send a block every ~2s + stats/latency every few seconds, so
// 10 msg/s sustained with a 30-message burst is generous headroom.
const MSG_RATE_PER_SEC = parseInt(process.env.ETHSTATS_MSG_RATE || '10');
const MSG_BURST        = parseInt(process.env.ETHSTATS_MSG_BURST || '30');
// Prometheus scrape endpoint for this process's registry (#501).
const METRICS_PORT    = parseInt(process.env.ETHSTATS_METRICS_PORT || '9107');
// Consecutive dropped messages before the connection is closed as abusive.
const MSG_VIOLATION_LIMIT = 100;
// reth nodes emit events we don't handle (e.g. 'new-payload') thousands of
// times an hour — log unknown events at most once per node per 5 minutes.
const UNKNOWN_EVENT_LOG_INTERVAL_MS = 5 * 60 * 1000;

if (!DATABASE_URL) {
  process.stderr.write(JSON.stringify({
    timestamp: new Date().toISOString(), level: 'fatal',
    service: 'skynet-ethstats', message: 'DATABASE_URL environment variable is required',
  }) + '\n');
  process.exit(1);
}

if (!SECRETS_RAW) {
  process.stderr.write(JSON.stringify({
    timestamp: new Date().toISOString(), level: 'warn',
    service: 'skynet-ethstats',
    message: PUBLIC_LOGIN_ENABLED
      ? 'ETHSTATS_WS_SECRET is not set — shared-secret connections will be REJECTED; only the public login and per-node keys are accepted'
      : 'ETHSTATS_WS_SECRET is not set — ALL connections will be REJECTED (fail-closed)',
  }) + '\n');
}

// =============================================================================
// Structured logging (JSON-lines, same shape as ws-server.ts)
// =============================================================================

type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'fatal';

function jsonLog(level: LogLevel, message: string, context?: Record<string, unknown>): void {
  const entry: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    level,
    service: 'skynet-ethstats',
    message,
    ...context,
  };
  process.stdout.write(JSON.stringify(entry) + '\n');
}

// =============================================================================
// Database pool
// =============================================================================

// ~150 reporters' ingest writes share this pool. At max:5 the writes queued
// inside the process faster than they drained: 3.5 GB RSS and node/tip data
// 79 min behind after 8 h (2026-11-14). 20 keeps up; Postgres allows 100.
const pool = new Pool({
  connectionString: DATABASE_URL as string,
  max: parseInt(process.env.ETHSTATS_DB_POOL_MAX || '20'),
  idleTimeoutMillis: 30_000,
  // A hung query must not hold a pool slot forever (see the block-stall watchdog below).
  query_timeout: 15_000,
});
// Hello auth gets its own pool: on the shared max:5 pool every hello queued
// behind ~110 nodes' ingest writes (8.5 s to 'ready' measured), and clients
// with a 10 s login deadline (xOneTS) never got in.
const authPool = new Pool({
  connectionString: DATABASE_URL as string,
  max: 2,
  idleTimeoutMillis: 30_000,
});

// =============================================================================
// Per-connection state
// =============================================================================

interface EthstatsSocket extends WebSocket {
  /** Remote IP (via X-Forwarded-For or socket) */
  remoteIp: string;
  /** Wall-clock ms when connection was opened */
  connectedAt: number;
  /** true after a valid hello handshake */
  authenticated: boolean;
  /** node name from hello.id */
  nodeName: string;
  /** accumulated partial record for this session */
  nodeRecord: Partial<EthstatsNodeRecord> & { name: string };
  /** signature of the last metrics row written for this connection (#517) */
  lastMetricsSig?: string;
  /** wall-clock ms of the last metrics row written for this connection */
  lastMetricsAt?: number;
  /** per-connection message rate limiter (#550) */
  msgBucket: TokenBucket;
  /** consecutive messages dropped by the bucket — close at the limit */
  msgViolations: number;
  /** deadline for completing the hello handshake (cleared on auth) */
  helloTimer?: NodeJS.Timeout;
}

/** Last time an unknown-event log line was emitted, keyed by node name / IP. */
const lastUnknownEventLogAt = new Map<string, number>();

/**
 * node_metrics sampling: a row is written when the node's state signature
 * (sync state, client) changes, otherwise at most once per this interval per
 * connection. Per-block values ride along in the next sampled row; the live
 * values are in skynet.nodes. MAX(collected_at) staleness checks keep working
 * because a connected node still gets a row every interval.
 */
const METRICS_SAMPLE_MS = Math.max(
  1000,
  Number.parseInt(process.env.ETHSTATS_METRICS_SAMPLE_MS ?? '', 10) || 60 * 1000
);

/**
 * Upsert the accumulated node record, sampling metrics rows (see
 * METRICS_SAMPLE_MS). The nodes upsert (presence/last_seen) always runs.
 *
 * opts.recordPropagation (#750): set only for live 'block' events so the
 * seal→import delay lands in skynet.block_propagation with now ≈ receive
 * time. Independent of the metrics dedupe — a suppressed metrics row must
 * not suppress the propagation row.
 */
async function persistNodeRecord(
  ws: EthstatsSocket,
  event: string,
  opts: { recordPropagation?: boolean; nodeUpdate?: boolean } = {}
): Promise<void> {
  const sig = metricsSignature(ws.nodeRecord);
  const now = Date.now();
  const skipMetrics =
    sig === ws.lastMetricsSig && now - (ws.lastMetricsAt ?? 0) < METRICS_SAMPLE_MS;
  try {
    await upsertEthstatsNode(pool, ws.nodeRecord, now, {
      skipMetrics,
      recordPropagation: opts.recordPropagation,
      nodeUpdate: opts.nodeUpdate,
    });
    if (!skipMetrics) {
      ws.lastMetricsSig = sig;
      ws.lastMetricsAt = now;
    }
  } catch (err) {
    jsonLog('error', 'ethstats_db_error', {
      event,
      node: ws.nodeName,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// =============================================================================
// Helpers
// =============================================================================

function send(ws: WebSocket, payload: unknown): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // ignore send errors on a closing socket
  }
}

function sendEmit(ws: WebSocket, event: string, payload?: unknown): void {
  if (payload !== undefined) {
    send(ws, { emit: [event, payload] });
  } else {
    send(ws, { emit: [event] });
  }
}

// NOTE: no primus ping timer here on purpose — see the PRIMUS_PING_MS comment
// above. Session liveness is the client's node-ping → our node-pong, plus
// TCP/TLS keepalive from the ws transport.

// =============================================================================
// Message handler
// =============================================================================

async function handleMessage(ws: EthstatsSocket, raw: string): Promise<void> {
  // Primus pong — ignore
  if (raw.startsWith('"primus::pong::') || raw.startsWith('"primus::ping::')) return;

  const envelope = parseEnvelope(raw);
  if (!envelope) {
    jsonLog('warn', 'ethstats_parse_fail', {
      remoteIp: ws.remoteIp,
      preview: raw.slice(0, 80),
    });
    return;
  }

  const { event, payload } = envelope;

  // #501: Prometheus ingest-rate series (label allowlisted inside the helper —
  // event names are node-controlled wire data).
  recordEthstatsEvent(event);

  // ── hello ──────────────────────────────────────────────────────────────────
  if (event === 'hello') {
    if (!payload || typeof payload !== 'object') {
      ws.close(1008, 'bad hello payload');
      return;
    }
    const hp = payload as HelloPayload;
    const rec = mapHello(hp);
    // #549: refuse forged chains at the door — without this a leaked shared
    // secret renders any invented chain as a phantom network on /stats.
    if (!isChainAllowed(rec.chainId)) {
      jsonLog('warn', 'ethstats_chain_rejected', {
        remoteIp: ws.remoteIp,
        nodeId: String(hp.id ?? ''),
        net: hp.info?.net,
      });
      ws.close(1008, 'chain not allowed');
      return;
    }
    // #585: the shared secret authenticates ANY name — one leak = fleet-wide
    // impersonation. A node may instead hello with its own api_keys key,
    // bound to (name, chain); auth_mode is logged for the #586 cutover.
    const auth = await resolveHelloAuth(
      authPool,
      {
        secret: String(hp.secret ?? ''),
        name: rec.name,
        chainId: rec.chainId,
        sharedSecretsRaw: SECRETS_RAW,
        remoteIp: ws.remoteIp,
      },
      {
        enforceKeyedNames: ENFORCE_KEYED_NAMES,
        sharedSecretDisabled: SHARED_SECRET_DISABLED,
        publicLogin: PUBLIC_LOGIN_ENABLED,
      },
    );
    if (!auth.ok) {
      jsonLog('warn', 'ethstats_auth_fail', {
        remoteIp: ws.remoteIp,
        nodeId: String(hp.id ?? ''),
        reason: auth.reason,
      });
      const closeReason =
        auth.reason === 'name-registered'
          ? 'name registered — node key required'
          : auth.reason === 'shared-secret-disabled'
            ? 'shared secret disabled — node key required'
            : auth.reason === 'denylisted'
              ? 'denied'
              : auth.reason === 'key-state-unavailable'
                ? 'try again later'
                : 'invalid secret';
      ws.close(1008, closeReason);
      return;
    }
    if (auth.keyStateError) {
      jsonLog('warn', 'ethstats_auth_keystate_error', {
        remoteIp: ws.remoteIp,
        nodeId: String(hp.id ?? ''),
      });
    }
    if (auth.sharedOnKeyedName) {
      // Migration shadow log (#586): this name holds a per-node key but is
      // still using the shared secret — it must migrate before enforcement.
      jsonLog('warn', 'ethstats_shared_on_keyed_name', {
        remoteIp: ws.remoteIp,
        node: rec.name,
      });
    }
    ws.authenticated = true;
    if (ws.helloTimer) {
      clearTimeout(ws.helloTimer);
      ws.helloTimer = undefined;
    }
    ws.nodeName = rec.name;
    // Persist the client IP (proxy-verified via remoteIpFromRequest, #551);
    // strip the ::ffff: IPv4-mapped prefix when present.
    rec.nodeIp = ws.remoteIp.startsWith('::ffff:')
      ? ws.remoteIp.slice('::ffff:'.length)
      : ws.remoteIp;
    ws.nodeRecord = rec;

    jsonLog('info', 'ethstats_hello', {
      remoteIp: ws.remoteIp,
      node: rec.name,
      net: hp.info?.net,
      client: hp.info?.node,
      auth_mode: auth.mode,
    });

    sendEmit(ws, 'ready');
    // No primus ping is armed: once the client has completed a valid hello we
    // only speak emit frames. reth clients used to drop the connection at
    // exactly PRIMUS_PING_MS because they can't parse "primus::ping" frames;
    // geth clients are unaffected (they rely on node-ping/node-pong).
    return;
  }

  // All subsequent events require authentication
  if (!ws.authenticated) {
    ws.close(1008, 'not authenticated');
    return;
  }

  switch (event) {
    // ── node-ping ────────────────────────────────────────────────────────────
    case 'node-ping': {
      const pong = makeNodePong(payload as NodePingPayload);
      sendEmit(ws, 'node-pong', pong);
      break;
    }

    // ── block ────────────────────────────────────────────────────────────────
    case 'block': {
      const blockRec = mapBlock(payload as BlockPayload);
      // Merge: newer block data overwrites existing fields
      Object.assign(ws.nodeRecord, blockRec);
      if (ws.nodeRecord.chainId != null && shouldPersistBlocks(ws.nodeRecord.chainId) && shouldRecordStatsBlock(ws.nodeRecord)) blockEventsSinceCheck++;
      ws.nodeRecord.isActive = true;
      // #750: live block report — record per-node seal→import latency.
      await persistNodeRecord(ws, event, { recordPropagation: true });
      break;
    }

    // ── stats ────────────────────────────────────────────────────────────────
    case 'stats': {
      const statsRec = mapStats(payload as StatsPayload);
      Object.assign(ws.nodeRecord, statsRec);
      // RT-SERVER-1: node-level event → throttled stats_node_update notify.
      // Metrics rows are sampled like block events (persistNodeRecord).
      await persistNodeRecord(ws, event, { nodeUpdate: true });
      break;
    }

    // ── pending ──────────────────────────────────────────────────────────────
    case 'pending': {
      const pendingRec = mapPending(payload as PendingPayload);
      Object.assign(ws.nodeRecord, pendingRec);
      // RT-SERVER-1: node-level event → throttled stats_node_update notify.
      // Metrics rows are sampled like block events (persistNodeRecord).
      await persistNodeRecord(ws, event, { nodeUpdate: true });
      break;
    }

    // ── latency ──────────────────────────────────────────────────────────────
    case 'latency': {
      const latRec = mapLatency(payload as LatencyPayload);
      Object.assign(ws.nodeRecord, latRec);
      // RT-SERVER-1: node-level event → throttled stats_node_update notify.
      // Metrics rows are sampled like block events (persistNodeRecord).
      await persistNodeRecord(ws, event, { nodeUpdate: true });
      break;
    }

    // ── history ──────────────────────────────────────────────────────────────
    case 'history': {
      // Ingest index-0 block (the newest) and ignore the rest for v1
      if (payload && typeof payload === 'object') {
        const hist = payload as { id?: string; history?: BlockPayload['block'][] };
        if (Array.isArray(hist.history) && hist.history.length > 0) {
          const newest = hist.history[0];
          if (newest) {
            const blockRec = mapBlock({ id: ws.nodeName, block: newest });
            Object.assign(ws.nodeRecord, blockRec);
            await persistNodeRecord(ws, event);
          }
        }
      }
      break;
    }

    default: {
      // Ignore unknown events — do NOT crash. Rate-limited to one log line
      // per node per UNKNOWN_EVENT_LOG_INTERVAL_MS: reth nodes spam events
      // like 'new-payload' (~2710 lines in one audit window).
      const key = ws.nodeName || ws.remoteIp;
      const now = Date.now();
      const lastLogged = lastUnknownEventLogAt.get(key) ?? 0;
      if (now - lastLogged >= UNKNOWN_EVENT_LOG_INTERVAL_MS) {
        lastUnknownEventLogAt.set(key, now);
        jsonLog('debug', 'ethstats_unknown_event', { event, node: ws.nodeName });
      }
    }
  }
}

// =============================================================================
// Main
// =============================================================================

// Block-stall watchdog (2026-12-14): the process once kept upserting nodes but
// stopped writing stats_blocks for every chain; with the reference head frozen,
// every node showed "ahead of reference" until a restart. If block events keep
// arriving (live, storable blocks only) but no new stats_blocks row lands for STALL_MS, exit and let pm2
// restart us. ponytail: a restart, not a root-cause fix; it logs the stall so the next one can be traced.
const STALL_MS = parseInt(process.env.ETHSTATS_BLOCK_STALL_MS || String(3 * 60_000));
let blockEventsSinceCheck = 0;
function startBlockStallWatchdog(): void {
  let stalledSince: number | null = null;
  setInterval(async () => {
    const events = blockEventsSinceCheck;
    blockEventsSinceCheck = 0;
    try {
      const r = await pool.query(
        "SELECT EXTRACT(EPOCH FROM now() - max(first_seen_at)) * 1000 AS age_ms FROM skynet.stats_blocks WHERE first_seen_at > now() - interval '1 hour'");
      const ageMs = r.rows[0]?.age_ms == null ? Infinity : Number(r.rows[0].age_ms);
      if (events === 0 || ageMs < STALL_MS) { stalledSince = null; return; }
      stalledSince ??= Date.now();
      jsonLog('error', 'ethstats_block_stall', { blockEvents: events, newestRowAgeMs: Math.round(ageMs), totalCount: pool.totalCount, idleCount: pool.idleCount, waitingCount: pool.waitingCount });
    } catch (err) {
      if (events === 0) return;
      stalledSince ??= Date.now();
      jsonLog('error', 'ethstats_block_stall', { blockEvents: events, error: err instanceof Error ? err.message : String(err), waitingCount: pool.waitingCount });
    }
    if (stalledSince != null && Date.now() - stalledSince >= 60_000) {
      jsonLog('error', 'ethstats_block_stall_restart', { stalledForMs: Date.now() - stalledSince });
      process.exit(1);
    }
  }, 60_000).unref();
}

function main(): void {
  startBlockStallWatchdog();
  // #501: expose this process's prom-client registry for Prometheus scrapes.
  startMetricsHttpServer({ port: METRICS_PORT, service: 'skynet-ethstats', log: jsonLog });

  const wss = new WebSocketServer({
    port: ETHSTATS_PORT,
    path: '/api',                  // geth dials wss://host:port/api
    maxPayload: MAX_MSG_BYTES,
  });

  wss.on('connection', (socket: WebSocket, req: IncomingMessage) => {
    // ── Connection cap ────────────────────────────────────────────────────────
    if (wss.clients.size > MAX_CONNECTIONS) {
      jsonLog('warn', 'ethstats_conn_cap', {
        max: MAX_CONNECTIONS,
        current: wss.clients.size,
      });
      socket.close(1013, 'server at capacity');
      return;
    }

    const ws = socket as EthstatsSocket;
    // #551: X-Real-IP / LAST XFF entry only — the first XFF entry is
    // client-controlled and was persisted as the node's public IP.
    ws.remoteIp = remoteIpFromRequest(req);

    // ── Per-IP connection cap ────────────────────────────────────────────────
    // R9: without this, one source can hold every slot under the global cap
    // with sockets that never speak.
    let ipCount = 0;
    wss.clients.forEach((c) => {
      if ((c as EthstatsSocket).remoteIp === ws.remoteIp) ipCount++;
    });
    if (ipCount > MAX_CONN_PER_IP) {
      jsonLog('warn', 'ethstats_ip_conn_cap', {
        remoteIp: ws.remoteIp,
        max: MAX_CONN_PER_IP,
      });
      socket.close(1013, 'too many connections from this IP');
      return;
    }

    ws.connectedAt    = Date.now();
    ws.authenticated  = false;
    ws.nodeName       = '';
    ws.nodeRecord     = { name: '' };
    ws.msgBucket      = new TokenBucket(MSG_RATE_PER_SEC, MSG_BURST);
    ws.msgViolations  = 0;

    // ── Hello handshake deadline ─────────────────────────────────────────────
    // R9: close sockets that never complete hello; cleared on successful auth.
    ws.helloTimer = setTimeout(() => {
      if (!ws.authenticated) {
        jsonLog('warn', 'ethstats_hello_timeout', { remoteIp: ws.remoteIp });
        ws.close(1008, 'hello timeout');
      }
    }, HELLO_TIMEOUT_MS);
    ws.helloTimer.unref?.();

    jsonLog('info', 'ethstats_connected', {
      remoteIp: ws.remoteIp,
      activeConnections: wss.clients.size,
    });

    ws.on('message', (data: Buffer | string) => {
      // #550: bound per-connection message rate BEFORE any parsing/DB work.
      if (!ws.msgBucket.tryConsume()) {
        ws.msgViolations++;
        if (ws.msgViolations === 1 || ws.msgViolations % 50 === 0) {
          jsonLog('warn', 'ethstats_rate_limited', {
            remoteIp: ws.remoteIp,
            node: ws.nodeName || '(unauthenticated)',
            violations: ws.msgViolations,
          });
        }
        if (ws.msgViolations >= MSG_VIOLATION_LIMIT) {
          ws.close(1008, 'message rate exceeded');
        }
        return;
      }
      ws.msgViolations = 0;
      let raw: string;
      try {
        raw = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
      } catch {
        return;
      }
      handleMessage(ws, raw).catch((err) => {
        jsonLog('error', 'ethstats_handler_error', {
          node: ws.nodeName,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    });

    ws.on('close', (code: number, reason: Buffer) => {
      if (ws.helloTimer) {
        clearTimeout(ws.helloTimer);
        ws.helloTimer = undefined;
      }
      // Drop the rate-limit bookkeeping for this node so the map can't grow
      // unbounded across reconnects.
      lastUnknownEventLogAt.delete(ws.nodeName);
      lastUnknownEventLogAt.delete(ws.remoteIp);
      const durationSeconds = Math.round((Date.now() - ws.connectedAt) / 1000);
      jsonLog('info', 'ethstats_disconnected', {
        remoteIp: ws.remoteIp,
        node: ws.nodeName || '(unauthenticated)',
        code,
        reason: reason?.toString() ?? '',
        durationSeconds,
        activeConnections: wss.clients.size,
      });
    });

    ws.on('error', (err: Error) => {
      jsonLog('error', 'ethstats_socket_error', {
        remoteIp: ws.remoteIp,
        node: ws.nodeName || '(unauthenticated)',
        error: err.message,
      });
    });
  });

  jsonLog('info', 'ethstats_server_started', {
    port: ETHSTATS_PORT,
    path: '/api',
    maxPayloadMb: MAX_MSG_BYTES / (1024 * 1024),
    maxConnections: MAX_CONNECTIONS,
    maxConnectionsPerIp: MAX_CONN_PER_IP,
    helloTimeoutMs: HELLO_TIMEOUT_MS,
    primusPingDisabled: true, // primus pings are no longer sent (reth flapping fix)
    deprecatedPrimusPingMs: PRIMUS_PING_MS,
    secretsConfigured: SECRETS_RAW.split('|').filter(Boolean).length,
    publicLogin: PUBLIC_LOGIN_ENABLED,
    db: (DATABASE_URL as string).replace(/:[^:@]+@/, ':***@'),
  });

  // ── Graceful shutdown ───────────────────────────────────────────────────────
  const shutdown = (signal: string): void => {
    jsonLog('info', 'ethstats_shutdown', { signal });
    wss.clients.forEach((s) => {
      s.close(1001, 'server shutting down');
    });
    wss.close(() => {
      Promise.all([pool.end(), authPool.end()]).then(() => process.exit(0)).catch(() => process.exit(1));
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT',  () => shutdown('SIGINT'));
}

main();
