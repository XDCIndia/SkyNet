/**
 * Health-check primitives for /api/v1/health.
 *
 * Keeps the route handler thin and each check independently testable.
 * No auth is required on the health endpoint — load balancers and
 * monitoring systems (e.g. UptimeRobot, Prometheus blackbox) hit it
 * unauthenticated.
 */

import { query } from './db';
import { logger } from './logger';
// #690: self-monitoring — ingestor lag + component liveness for the beacon.
import {
  computeIngestorLag,
  getSelfMetricRows,
  freshnessStatus,
  SELF_METRIC,
  INGESTOR_LAG_WARN_SECONDS,
  INGESTOR_LAG_CRIT_SECONDS,
  COLLECTOR_STALE_WARN_SECONDS,
  COLLECTOR_STALE_CRIT_SECONDS,
  type ComponentStatus,
} from './self-monitor';
import * as net from 'net';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type CheckStatus = 'ok' | 'degraded' | 'fail';

export interface CheckResult {
  status: CheckStatus;
  latency_ms?: number;
  detail?: string | number | Record<string, unknown>;
}

export interface HealthPayload {
  status: 'ok' | 'degraded' | 'down';
  checks: {
    db: CheckResult;
    ws: CheckResult;
    jobs: CheckResult;
  };
  /** #690: ingest pipeline freshness — what external probes key on. */
  chain: {
    last_block_ingested: number | null;
    last_ingest_at: string | null;
    lag_seconds: number | null;
  };
  /** #690: per-component up/down for the "who watches the watcher" view. */
  components: {
    database: ComponentStatus;
    websocket: ComponentStatus;
    collector: ComponentStatus;
    ingestor: ComponentStatus;
  };
  version: string;
  uptime: number;
}

// ---------------------------------------------------------------------------
// Individual checks
// ---------------------------------------------------------------------------

/** Verifies DB reachability with a hard 1 s timeout. */
export async function checkDatabase(): Promise<CheckResult> {
  const start = Date.now();
  try {
    // AbortController-style timeout: race the query against a 1 s timer
    const result = await Promise.race<CheckResult>([
      (async () => {
        const rows = await query<{ node_count: string }>(
          'SELECT COUNT(*) AS node_count FROM skynet.nodes'
        );
        return {
          status: 'ok' as const,
          latency_ms: Date.now() - start,
          detail: { node_count: parseInt(rows.rows[0]?.node_count ?? '0', 10) },
        };
      })(),
      new Promise<CheckResult>((_, reject) =>
        setTimeout(() => reject(new Error('DB timeout')), 1000)
      ),
    ]);
    return result;
  } catch (err) {
    logger.warn('Health: DB check failed', { error: String(err) });
    return {
      status: 'fail',
      latency_ms: Date.now() - start,
      detail: String(err),
    };
  }
}

/** Checks whether the WebSocket server port (default 3006) is listening. */
export async function checkWebSocket(): Promise<CheckResult> {
  const port = parseInt(process.env.WS_PORT ?? '3006', 10);
  const start = Date.now();

  return new Promise<CheckResult>((resolve) => {
    const socket = new net.Socket();
    const timeout = setTimeout(() => {
      socket.destroy();
      resolve({
        status: 'degraded',
        latency_ms: Date.now() - start,
        detail: `port ${port} timeout`,
      });
    }, 500);

    socket.connect(port, '127.0.0.1', () => {
      clearTimeout(timeout);
      socket.destroy();
      resolve({ status: 'ok', latency_ms: Date.now() - start });
    });

    socket.on('error', () => {
      clearTimeout(timeout);
      socket.destroy();
      resolve({
        status: 'degraded',
        latency_ms: Date.now() - start,
        detail: `port ${port} unreachable`,
      });
    });
  });
}

/**
 * Returns the timestamp of the most recent successful background-job
 * heartbeat, sourced from `skynet.node_metrics` (the collector inserts
 * a row there every collection cycle — if nothing has landed in the last
 * 5 minutes we call it degraded).
 */
export async function checkBackgroundJobs(): Promise<CheckResult> {
  const start = Date.now();
  try {
    const result = await query<{ last_heartbeat: string | null }>(
      `SELECT MAX(collected_at) AS last_heartbeat FROM skynet.node_metrics`
    );
    const ts = result.rows[0]?.last_heartbeat;
    if (!ts) {
      return { status: 'degraded', detail: 'no metrics collected yet' };
    }
    const ageMs = Date.now() - new Date(ts).getTime();
    const status: CheckStatus = ageMs < 5 * 60 * 1000 ? 'ok' : 'degraded';
    return {
      status,
      latency_ms: Date.now() - start,
      detail: { last_heartbeat: ts, age_seconds: Math.round(ageMs / 1000) },
    };
  } catch (err) {
    logger.warn('Health: jobs check failed', { error: String(err) });
    return {
      status: 'degraded',
      latency_ms: Date.now() - start,
      detail: String(err),
    };
  }
}

// ---------------------------------------------------------------------------
// Aggregator
// ---------------------------------------------------------------------------

/** Rolls up individual checks into the canonical HealthPayload. */
export async function buildHealthPayload(): Promise<HealthPayload> {
  const [db, ws, jobs, lag, selfMetrics] = await Promise.all([
    checkDatabase(),
    checkWebSocket(),
    checkBackgroundJobs(),
    // #690: ingestor lag (last block ingested, lag seconds) and collector
    // self-samples. Both degrade to nulls when the DB is down or migration
    // 140 is missing — they never fail the beacon by themselves.
    computeIngestorLag(),
    getSelfMetricRows(),
  ]);

  // #690: component up/down roll-up.
  const components: HealthPayload['components'] = {
    database: db.status === 'fail' ? 'down' : 'up',
    websocket: ws.status === 'ok' ? 'up' : 'degraded',
    ingestor: freshnessStatus(lag.lagSeconds, INGESTOR_LAG_WARN_SECONDS, INGESTOR_LAG_CRIT_SECONDS),
    collector: (() => {
      const lastCycle = selfMetrics.rows.find((r) => r.metric === SELF_METRIC.COLLECTOR_LAST_CYCLE);
      const age = lastCycle
        ? Math.max(0, Math.round((Date.now() - new Date(lastCycle.updated_at).getTime()) / 1000))
        : null;
      return freshnessStatus(age, COLLECTOR_STALE_WARN_SECONDS, COLLECTOR_STALE_CRIT_SECONDS);
    })(),
  };

  // Overall status: any 'fail' → down; any 'degraded' → degraded; else ok.
  // A 'down' ingestor means SkyNet is serving stale data — report degraded
  // (the process is alive, the pipeline is not) rather than down.
  let status: HealthPayload['status'] = 'ok';
  if (db.status === 'fail') {
    status = 'down';
  } else if (
    db.status === 'degraded' ||
    ws.status === 'degraded' ||
    jobs.status === 'degraded' ||
    components.ingestor === 'down' ||
    components.collector === 'down'
  ) {
    status = 'degraded';
  }

  return {
    status,
    checks: { db, ws, jobs },
    chain: {
      last_block_ingested: lag.lastBlockIngested,
      last_ingest_at: lag.lastIngestAt,
      lag_seconds: lag.lagSeconds,
    },
    components,
    version:
      process.env.NEXT_PUBLIC_BUILD_SHA ??
      process.env.APP_VERSION ??
      'unknown',
    uptime: Math.floor(process.uptime()),
  };
}
