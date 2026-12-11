/**
 * SkyNet Self-Monitoring — Issue #690: who watches the watcher
 *
 * Meta-observability for SkyNet itself. Two producer processes publish
 * samples into `skynet.self_metrics` (migration 143):
 *   - the collector (Next.js process, lib/collector.ts) writes cycle
 *     duration, DB write latency, nodes collected/failed and cumulative
 *     error counters after every collection tick;
 *   - the standalone ws-server (ws-server.ts) writes WebSocket queue depth
 *     (sum of per-socket bufferedAmount) and connected-client counts.
 *
 * Consumers:
 *   - the public /api/v1/health beacon (lib/health.ts) — component up/down,
 *     last block ingested, lag seconds;
 *   - GET /api/v1/self-monitoring — the full snapshot behind the
 *     SelfMonitoringPanel dashboard component;
 *   - scripts/dead-mans-switch.mjs — external probe that alerts when the
 *     beacon goes dark.
 *
 * Everything degrades gracefully when migration 143 has not been applied:
 * producers skip writes, consumers report `storageReady: false`.
 */

import { listChains } from './chains';
import { rpcUrlsForChain } from './rpc';
import { getActiveEndpoint, pickEndpoint, redactUrl } from './rpc-endpoint-pool';
import { getNodeRpcBreaker } from './outbound-breakers';
import { CircuitState } from './circuit-breaker';
import { query } from './db';
import { logger } from './logger';
import { newestCollectedAt, maxBlockHeightLast15m } from '@/lib/db/queries/node-metrics-internal';

// ---------------------------------------------------------------------------
// Metric names (single source of truth for producers and consumers)
// ---------------------------------------------------------------------------

export const SELF_METRIC = {
  /** Last collector cycle; value = duration ms, detail = per-cycle counts. */
  COLLECTOR_LAST_CYCLE: 'collector.last_cycle',
  /** Slowest node_metrics INSERT of the last cycle, in ms. */
  COLLECTOR_DB_WRITE_LATENCY: 'collector.db_write_latency_ms',
  /** Cumulative collection cycles since process start. */
  COLLECTOR_CYCLES_TOTAL: 'collector.cycles_total',
  /** Cumulative per-node collection failures since process start. */
  COLLECTOR_ERRORS_TOTAL: 'collector.errors_total',
  /** Sum of ws.bufferedAmount across all connected dashboard sockets. */
  WS_QUEUE_DEPTH: 'ws.queue_depth_bytes',
  /** Connected dashboard WebSocket clients. */
  WS_CLIENTS: 'ws.clients',
  /** Background worker/scheduler heartbeat; value = running job count. */
  WORKER_HEARTBEAT: 'worker.heartbeat',
} as const;

export type SelfMetricName = (typeof SELF_METRIC)[keyof typeof SELF_METRIC];

// ---------------------------------------------------------------------------
// Thresholds (env-tunable)
// ---------------------------------------------------------------------------

/** Ingestor lag: node_metrics older than this ⇒ degraded / down. */
export const INGESTOR_LAG_WARN_SECONDS = parseInt(process.env.SELFMON_INGESTOR_LAG_WARN_SECONDS ?? '120', 10);
export const INGESTOR_LAG_CRIT_SECONDS = parseInt(process.env.SELFMON_INGESTOR_LAG_CRIT_SECONDS ?? '300', 10);

/** Collector liveness: no cycle within this window ⇒ degraded / down. */
export const COLLECTOR_STALE_WARN_SECONDS = parseInt(process.env.SELFMON_COLLECTOR_STALE_WARN_SECONDS ?? '120', 10);
export const COLLECTOR_STALE_CRIT_SECONDS = parseInt(process.env.SELFMON_COLLECTOR_STALE_CRIT_SECONDS ?? '300', 10);

/** Background worker/scheduler heartbeat: stale => degraded / down. */
export const WORKER_STALE_WARN_SECONDS = parseInt(process.env.SELFMON_WORKER_STALE_WARN_SECONDS ?? '120', 10);
export const WORKER_STALE_CRIT_SECONDS = parseInt(process.env.SELFMON_WORKER_STALE_CRIT_SECONDS ?? '300', 10);

/** Aggregate WS queue depth (all sockets) ⇒ degraded / down. */
export const WS_QUEUE_WARN_BYTES = parseInt(process.env.SELFMON_WS_QUEUE_WARN_BYTES ?? String(4 * 1024 * 1024), 10);
export const WS_QUEUE_CRIT_BYTES = parseInt(process.env.SELFMON_WS_QUEUE_CRIT_BYTES ?? String(16 * 1024 * 1024), 10);

/** Window for the per-RPC-endpoint probe summary. */
const RPC_PROBE_WINDOW = '15 minutes';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ComponentStatus = 'up' | 'degraded' | 'down' | 'unknown';

export interface SelfMetricRow {
  metric: string;
  value: number;
  detail: Record<string, unknown>;
  updated_at: string;
}

export interface RpcEndpointHealth {
  endpoint: string;
  total: number;
  ok: number;
  avgLatencyMs: number | null;
  lastOk: boolean | null;
}

export interface SelfMonitoringSnapshot {
  storageReady: boolean;
  ingestor: {
    lastBlockIngested: number | null;
    lastIngestAt: string | null;
    lagSeconds: number | null;
    status: ComponentStatus;
  };
  collector: {
    lastCycleAt: string | null;
    lastCycleMs: number | null;
    dbWriteLatencyMs: number | null;
    nodesCollected: number | null;
    nodesFailed: number | null;
    cyclesTotal: number;
    errorsTotal: number;
    errorRate: number | null;
    status: ComponentStatus;
  };
  websocket: {
    queueDepthBytes: number | null;
    clients: number | null;
    sampledAt: string | null;
    status: ComponentStatus;
  };
  /** #1132: discv4 crawler health. measured=false when the crawler is not enabled. */
  p2pCrawler: P2pCrawlerHealth;
  rpcEndpointsReady: boolean;
  rpcEndpoints: RpcEndpointHealth[];
  /** #1142: endpoint currently serving each configured chain, credentials redacted. */
  activeRpcEndpoint: Array<{ chainId: number; endpoint: string | null; configured: number }>;
  timestamp: string;
}

export interface P2pCrawlerHealth {
  enabled: boolean;
  measured: boolean;
  lastSuccessAt: string | null;
  peersAlive: number | null;
  status: ComponentStatus;
}

export const P2P_CRAWLER_STALE_MINUTES = parseInt(process.env.SELFMON_P2P_CRAWLER_STALE_MINUTES ?? '30', 10);

/** Disabled -> unknown/unmeasured; enabled with no pong within the window (or ever) -> degraded. */
export function crawlerStatus(enabled: boolean, ageSeconds: number | null, staleMinutes = P2P_CRAWLER_STALE_MINUTES): ComponentStatus {
  if (!enabled) return 'unknown';
  if (ageSeconds == null || !Number.isFinite(ageSeconds)) return 'degraded';
  return ageSeconds > staleMinutes * 60 ? 'degraded' : 'up';
}

export function isP2pCrawlerEnabled(): boolean {
  return process.env.JOB_P2P_CRAWLER_ENABLED === 'true' || process.env.P2P_CRAWLER_ENABLED === 'true';
}

export async function getP2pCrawlerHealth(): Promise<P2pCrawlerHealth> {
  const enabled = isP2pCrawlerEnabled();
  if (!enabled) return { enabled, measured: false, lastSuccessAt: null, peersAlive: null, status: 'unknown' };
  try {
    const res = await query<{ last_success: string | null; alive: number }>(
      `SELECT MAX(last_seen) AS last_success, COUNT(*) FILTER (WHERE alive)::int AS alive FROM skynet.p2p_peers`
    );
    const lastSuccessAt = res.rows[0]?.last_success ? new Date(res.rows[0].last_success).toISOString() : null;
    return {
      enabled,
      measured: true,
      lastSuccessAt,
      peersAlive: Number(res.rows[0]?.alive ?? 0),
      status: crawlerStatus(enabled, ageSeconds(lastSuccessAt)),
    };
  } catch {
    // Table missing / DB error: enabled but unverifiable.
    return { enabled, measured: false, lastSuccessAt: null, peersAlive: null, status: 'unknown' };
  }
}

export interface WorkerHealth {
  lastHeartbeatAt: string | null;
  ageSeconds: number | null;
  runningJobs: number | null;
  status: ComponentStatus;
  state: string | null;
  /** True when the heartbeat could not be read (DB/error), not when it is merely missing. */
  readError?: boolean;
}

/** Background worker/scheduler liveness from self_metrics heartbeat. */
export async function getWorkerHealth(): Promise<WorkerHealth> {
  try {
    const res = await query<{ value: number; detail: Record<string, unknown>; updated_at: string }>(
      `SELECT value, detail, updated_at
         FROM skynet.self_metrics
        WHERE metric = $1
        LIMIT 1`,
      [SELF_METRIC.WORKER_HEARTBEAT]
    );
    const row = res.rows[0];
    if (!row) {
      return { lastHeartbeatAt: null, ageSeconds: null, runningJobs: null, status: 'unknown', state: null, readError: false };
    }
    const lastHeartbeatAt = row.updated_at ? new Date(row.updated_at).toISOString() : null;
    const age = ageSeconds(lastHeartbeatAt);
    const detail = row.detail ?? {};
    const state = typeof detail.state === 'string' ? detail.state : null;
    const runningJobs = Number.isFinite(Number(row.value)) ? Number(row.value) : null;
    if (state === 'stopped') {
      // Explicit shutdown: not "unknown", but not actively healthy.
      return { lastHeartbeatAt, ageSeconds: age, runningJobs, status: 'degraded', state, readError: false };
    }
    return {
      lastHeartbeatAt,
      ageSeconds: age,
      runningJobs,
      status: freshnessStatus(age, WORKER_STALE_WARN_SECONDS, WORKER_STALE_CRIT_SECONDS),
      state,
      readError: false,
    };
  } catch (err) {
    // Missing table / DB failure: report unknown (health route already reports DB separately).
    if (isMissingTableError(err)) {
      storageMissing = true;
    }
    logger.warn('Self-monitor: failed to read worker heartbeat', { error: String(err) });
    return { lastHeartbeatAt: null, ageSeconds: null, runningJobs: null, status: 'unknown', state: null, readError: true };
  }
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested)
// ---------------------------------------------------------------------------

/** Freshness → status. null age means "no data yet" → unknown. */
export function freshnessStatus(
  ageSeconds: number | null,
  warnAfter: number,
  critAfter: number
): ComponentStatus {
  if (ageSeconds === null || Number.isNaN(ageSeconds)) return 'unknown';
  if (ageSeconds >= critAfter) return 'down';
  if (ageSeconds >= warnAfter) return 'degraded';
  return 'up';
}

/** Queue depth → status. null depth means "no sample yet" → unknown. */
export function queueDepthStatus(
  depthBytes: number | null,
  warnBytes: number = WS_QUEUE_WARN_BYTES,
  critBytes: number = WS_QUEUE_CRIT_BYTES
): ComponentStatus {
  if (depthBytes === null || Number.isNaN(depthBytes)) return 'unknown';
  if (depthBytes >= critBytes) return 'down';
  if (depthBytes >= warnBytes) return 'degraded';
  return 'up';
}

/** Errors per cycle; null when nothing has run yet. */
export function collectorErrorRate(errorsTotal: number, cyclesTotal: number): number | null {
  if (!cyclesTotal || cyclesTotal <= 0) return null;
  return errorsTotal / cyclesTotal;
}

// ---------------------------------------------------------------------------
// Producer API — called by collector + ws-server processes
// ---------------------------------------------------------------------------

let storageMissing = false;
let storageWarned = false;

function isMissingTableError(err: unknown): boolean {
  return String(err).includes('does not exist') || String(err).includes('undefined_table');
}

/**
 * Upsert one self-monitoring sample. Never throws — self-monitoring must
 * not break the process it observes. When migration 143 is missing, writes
 * are skipped (logged once).
 */
export async function recordSelfMetric(
  metric: SelfMetricName,
  value: number,
  detail: Record<string, unknown> = {}
): Promise<void> {
  if (storageMissing) return;
  try {
    await query(
      `INSERT INTO skynet.self_metrics (metric, value, detail, updated_at)
       VALUES ($1, $2, $3::jsonb, NOW())
       ON CONFLICT (metric) DO UPDATE SET
         value = EXCLUDED.value,
         detail = EXCLUDED.detail,
         updated_at = NOW()`,
      [metric, value, JSON.stringify(detail)]
    );
  } catch (err) {
    if (isMissingTableError(err)) {
      storageMissing = true;
      if (!storageWarned) {
        storageWarned = true;
        logger.warn('Self-monitor: skynet.self_metrics missing (migration 143 not applied) — samples disabled');
      }
      return;
    }
    logger.warn('Self-monitor: failed to record sample', { metric, error: String(err) });
  }
}

// ---------------------------------------------------------------------------
// Consumer API — read by /api/v1/health and /api/v1/self-monitoring
// ---------------------------------------------------------------------------

/** All self-metric rows; storageReady=false when migration 143 is missing. */
export async function getSelfMetricRows(): Promise<{ rows: SelfMetricRow[]; storageReady: boolean }> {
  try {
    const result = await query<SelfMetricRow>(
      `SELECT metric, value, detail, updated_at FROM skynet.self_metrics`
    );
    return { rows: result.rows, storageReady: true };
  } catch (err) {
    if (isMissingTableError(err)) return { rows: [], storageReady: false };
    logger.warn('Self-monitor: failed to read self_metrics', { error: String(err) });
    return { rows: [], storageReady: false };
  }
}

export interface IngestorLag {
  lastBlockIngested: number | null;
  lastIngestAt: string | null;
  lagSeconds: number | null;
}

/** Last block ingested and how far the ingest pipeline lags behind wall-clock. */
export async function computeIngestorLag(): Promise<IngestorLag> {
  try {
    // Two queries on purpose — the fields need different treatment, and the
    // single unbounded aggregate they replace was the slowest thing in
    // /api/v1/health by an order of magnitude.
    //
    // `SELECT MAX(block_height), MAX(collected_at) FROM node_metrics` with no
    // WHERE was a Parallel Seq Scan over 12.28M rows: measured 903ms, and
    // growing with the table (5.4M rows one day earlier). buildHealthPayload
    // runs this inside a Promise.all, so it set the floor for the whole health
    // endpoint — ~700ms of an ~720ms response, while the four reported checks
    // summed to 21ms. The beacon is polled, so that cost is paid constantly.
    //
    // 1. lastIngestAt is deliberately NOT bounded to a window. It drives
    //    lagSeconds, and a stale ingestor must report "3 hours behind", not
    //    null — bounding it would turn very-stale into unknown, the same
    //    absent-vs-unhealthy conflation fixed in #850. ORDER BY + LIMIT 1 walks
    //    idx_metrics_collected_at and returns in 0.042ms, giving a value
    //    identical to the old MAX.
    const ingestResult = await newestCollectedAt((s) => query<{ last_ingest: string | null }>(s));
    // 2. lastBlockIngested DOES need a bounded MAX, and cannot use the latest
    //    row's own block_height: some nodes report block_height = 0 as a
    //    sentinel, and the newest row is currently one of them, so the latest
    //    row would report 0 while the real recent tip is ~83.7M. A 15-minute
    //    MAX is index-driven (24ms) and is what "last block ingested" means —
    //    a global MAX across all retained history is no more correct, just
    //    slower and potentially staler.
    const blockResult = await maxBlockHeightLast15m((s) => query<{ last_block: string | null }>(s));
    const row = {
      last_block: blockResult.rows[0]?.last_block ?? null,
      last_ingest: ingestResult.rows[0]?.last_ingest ?? null,
    };
    const lastIngestAt = row?.last_ingest ?? null;
    return {
      lastBlockIngested: row?.last_block != null ? Number(row.last_block) : null,
      lastIngestAt,
      lagSeconds: lastIngestAt
        ? Math.max(0, Math.round((Date.now() - new Date(lastIngestAt).getTime()) / 1000))
        : null,
    };
  } catch (err) {
    logger.warn('Self-monitor: ingestor lag query failed', { error: String(err) });
    return { lastBlockIngested: null, lastIngestAt: null, lagSeconds: null };
  }
}

/** Recent synthetic-probe health per configured RPC endpoint (migration 108). */
async function getRpcEndpointHealth(): Promise<{ endpoints: RpcEndpointHealth[]; ready: boolean }> {
  try {
    const result = await query<{
      endpoint_url: string;
      total: string;
      ok: string;
      avg_latency_ms: number | null;
      last_ok: boolean | null;
    }>(
      `SELECT endpoint_url,
              COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE ok)::int AS ok,
              ROUND(AVG(latency_ms))::int AS avg_latency_ms,
              (ARRAY_AGG(ok ORDER BY ts DESC))[1] AS last_ok
         FROM skynet.rpc_probe_results
        WHERE ts > NOW() - $1::interval
        GROUP BY endpoint_url
        ORDER BY endpoint_url`,
      [RPC_PROBE_WINDOW]
    );
    return {
      ready: true,
      endpoints: result.rows.map((r) => ({
        endpoint: r.endpoint_url,
        total: Number(r.total),
        ok: Number(r.ok),
        avgLatencyMs: r.avg_latency_ms != null ? Number(r.avg_latency_ms) : null,
        lastOk: r.last_ok,
      })),
    };
  } catch (err) {
    if (!isMissingTableError(err)) {
      logger.warn('Self-monitor: rpc probe query failed', { error: String(err) });
    }
    return { endpoints: [], ready: false };
  }
}

function ageSeconds(iso: string | null): number | null {
  if (!iso) return null;
  return Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
}

/** Active (last-successful, else top-ranked) endpoint for each chain with its own RPC env key. */
export function activeRpcEndpoints(): SelfMonitoringSnapshot['activeRpcEndpoint'] {
  return listChains()
    .filter((c) => c.rpcEnvKey)
    .map((c) => {
      const urls = rpcUrlsForChain(c.chainId);
      const active =
        getActiveEndpoint(c.chainId) ??
        pickEndpoint(urls, undefined, (u) => getNodeRpcBreaker(u).getState() === CircuitState.OPEN);
      return { chainId: c.chainId, endpoint: active ? redactUrl(active) : null, configured: urls.length };
    });
}

/** Full meta-monitoring snapshot for the dashboard panel / API. */
export async function buildSelfMonitoringSnapshot(): Promise<SelfMonitoringSnapshot> {
  const [{ rows, storageReady }, lag, rpc, p2pCrawler] = await Promise.all([
    getSelfMetricRows(),
    computeIngestorLag(),
    getRpcEndpointHealth(),
    getP2pCrawlerHealth(),
  ]);

  const byMetric = new Map(rows.map((r) => [r.metric, r]));
  const lastCycle = byMetric.get(SELF_METRIC.COLLECTOR_LAST_CYCLE);
  const dbWrite = byMetric.get(SELF_METRIC.COLLECTOR_DB_WRITE_LATENCY);
  const cyclesTotal = Number(byMetric.get(SELF_METRIC.COLLECTOR_CYCLES_TOTAL)?.value ?? 0);
  const errorsTotal = Number(byMetric.get(SELF_METRIC.COLLECTOR_ERRORS_TOTAL)?.value ?? 0);
  const wsDepth = byMetric.get(SELF_METRIC.WS_QUEUE_DEPTH);
  const wsClients = byMetric.get(SELF_METRIC.WS_CLIENTS);

  const lastCycleAt = lastCycle?.updated_at ?? null;
  const lastCycleDetail = (lastCycle?.detail ?? {}) as {
    nodes_collected?: number;
    nodes_failed?: number;
  };

  return {
    storageReady,
    ingestor: {
      lastBlockIngested: lag.lastBlockIngested,
      lastIngestAt: lag.lastIngestAt,
      lagSeconds: lag.lagSeconds,
      status: freshnessStatus(lag.lagSeconds, INGESTOR_LAG_WARN_SECONDS, INGESTOR_LAG_CRIT_SECONDS),
    },
    collector: {
      lastCycleAt,
      lastCycleMs: lastCycle != null ? Number(lastCycle.value) : null,
      dbWriteLatencyMs: dbWrite != null ? Number(dbWrite.value) : null,
      nodesCollected: lastCycleDetail.nodes_collected ?? null,
      nodesFailed: lastCycleDetail.nodes_failed ?? null,
      cyclesTotal,
      errorsTotal,
      errorRate: collectorErrorRate(errorsTotal, cyclesTotal),
      status: freshnessStatus(ageSeconds(lastCycleAt), COLLECTOR_STALE_WARN_SECONDS, COLLECTOR_STALE_CRIT_SECONDS),
    },
    websocket: {
      queueDepthBytes: wsDepth != null ? Number(wsDepth.value) : null,
      clients: wsClients != null ? Number(wsClients.value) : null,
      sampledAt: wsDepth?.updated_at ?? null,
      status: queueDepthStatus(wsDepth != null ? Number(wsDepth.value) : null),
    },
    p2pCrawler,
    rpcEndpointsReady: rpc.ready,
    rpcEndpoints: rpc.endpoints,
    activeRpcEndpoint: activeRpcEndpoints(),
    timestamp: new Date().toISOString(),
  };
}
