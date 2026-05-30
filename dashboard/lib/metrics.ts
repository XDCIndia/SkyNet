/**
 * lib/metrics.ts — Prometheus metrics registry for SkyNet dashboard (#141)
 *
 * Exposes at GET /api/v1/metrics in Prometheus text format.
 * Uses prom-client (already in package.json v15.1.3).
 *
 * Metrics:
 *   skynet_http_request_duration_ms  — histogram, labels: route, method, status
 *   skynet_db_query_duration_ms      — histogram, labels: query
 *   skynet_cache_requests_total      — counter,   labels: key_prefix, result (hit|miss)
 *   skynet_http_requests_total       — counter,   labels: route, method, status
 *   skynet_errors_total              — counter,   labels: type
 */

import {
  Registry,
  Histogram,
  Counter,
  collectDefaultMetrics,
} from 'prom-client';

// Use a module-level singleton so hot-reloads in dev don't re-register metrics.
// In Next.js edge or serverless environments the module is fresh per request;
// the singleton pattern only matters for long-lived Node.js processes.
const globalForMetrics = globalThis as typeof globalThis & {
  __skynetMetricsRegistry?: Registry;
};

function createRegistry(): Registry {
  const registry = new Registry();

  // Collect Node.js default metrics (event loop lag, heap, GC, etc.)
  collectDefaultMetrics({ register: registry, prefix: 'skynet_nodejs_' });

  return registry;
}

export const metricsRegistry: Registry =
  globalForMetrics.__skynetMetricsRegistry ??
  (globalForMetrics.__skynetMetricsRegistry = createRegistry());

// ── HTTP request duration ──────────────────────────────────────────────────────
export const httpRequestDuration = new Histogram({
  name: 'skynet_http_request_duration_ms',
  help: 'HTTP request duration in milliseconds',
  labelNames: ['route', 'method', 'status'] as const,
  buckets: [10, 25, 50, 100, 200, 500, 1000, 2000, 5000],
  registers: [metricsRegistry],
});

// ── DB query duration ──────────────────────────────────────────────────────────
export const dbQueryDuration = new Histogram({
  name: 'skynet_db_query_duration_ms',
  help: 'Database query duration in milliseconds',
  labelNames: ['query'] as const,
  buckets: [1, 5, 10, 25, 50, 100, 250, 500, 1000],
  registers: [metricsRegistry],
});

// ── Cache hit / miss ───────────────────────────────────────────────────────────
export const cacheRequests = new Counter({
  name: 'skynet_cache_requests_total',
  help: 'Total cache lookups by key prefix and result',
  labelNames: ['key_prefix', 'result'] as const,
  registers: [metricsRegistry],
});

// ── HTTP request count by status ───────────────────────────────────────────────
export const httpRequestsTotal = new Counter({
  name: 'skynet_http_requests_total',
  help: 'Total HTTP requests',
  labelNames: ['route', 'method', 'status'] as const,
  registers: [metricsRegistry],
});

// ── Error count by type ────────────────────────────────────────────────────────
export const errorsTotal = new Counter({
  name: 'skynet_errors_total',
  help: 'Total errors by type',
  labelNames: ['type'] as const,
  registers: [metricsRegistry],
});

/**
 * recordRequest — call this from middleware or route handlers to emit
 * both the duration histogram and the request counter.
 */
export function recordRequest(
  route: string,
  method: string,
  status: number,
  durationMs: number
): void {
  const statusStr = String(status);
  httpRequestDuration.labels(route, method, statusStr).observe(durationMs);
  httpRequestsTotal.labels(route, method, statusStr).inc();
}

/**
 * recordDbQuery — wrap DB calls to track latency by query label.
 *
 * @example
 * const rows = await recordDbQuery('fleet_status', () => queryAll(sql));
 */
export async function recordDbQuery<T>(
  label: string,
  fn: () => Promise<T>
): Promise<T> {
  const end = dbQueryDuration.startTimer({ query: label });
  try {
    return await fn();
  } finally {
    end();
  }
}

/**
 * recordCacheAccess — track cache hit/miss ratio per key-prefix.
 */
export function recordCacheAccess(keyPrefix: string, hit: boolean): void {
  cacheRequests.labels(keyPrefix, hit ? 'hit' : 'miss').inc();
}
