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
 *   skynet_ethstats_events_total     — counter,   labels: event (#501)
 *   skynet_ws_connections            — gauge,     open dashboard WS clients (#501)
 *   skynet_ws_broadcasts_total       — counter,   labels: channel (#501)
 *   skynet_db_pool_clients           — gauge,     labels: state (total|idle|waiting) (#501)
 *   skynet_alerts_fired_total        — counter,   labels: severity (#501)
 *   skynet_alert_engine_runs_total   — counter,   labels: result (ok|error) (#501)
 *   skynet_rpc_probes_total          — counter,   labels: endpoint, region, result (#501)
 *   skynet_rpc_probe_duration_ms     — histogram, labels: endpoint, region (#501)
 *   skynet_stall_predictions_total   — counter,   labels: level (watch|predicted) (#501)
 *   skynet_ws_queue_depth_bytes      — gauge,     Σ bufferedAmount across sockets (#690)
 *   skynet_collector_cycles_total    — counter,   collection cycles completed (#690)
 *   skynet_collector_errors_total    — counter,   per-node collection failures (#690)
 *   skynet_ingest_duplicates_total   — counter,   deduped re-deliveries (#732)
 *   skynet_ingest_quota_rejections_total — counter, labels: reason (#732)
 *   skynet_ingest_active_series      — gauge,     labels: key_fingerprint (#732)
 *   skynet_bridge_parity_ratio       — gauge,     labels: bridge; minted/locked (#747)
 *   skynet_bridge_invariant_breaches_total — counter, labels: bridge (#747)
 *
 * Process topology: the Next.js dashboard serves this registry at
 * GET /api/v1/metrics. The standalone ws-server.ts / ethstats-server.ts
 * processes import this same module (their registries carry their own
 * counters plus skynet_nodejs_* process metrics) and expose it through
 * lib/metrics-http.ts on their own ports — Prometheus scrapes each job.
 */

import {
  Registry,
  Histogram,
  Counter,
  Gauge,
  collectDefaultMetrics,
  type HistogramConfiguration,
  type CounterConfiguration,
  type GaugeConfiguration,
} from 'prom-client';

// Use a module-level singleton so hot-reloads in dev don't re-register metrics.
// In Next.js edge or serverless environments the module is fresh per request;
// the singleton pattern only matters for long-lived Node.js processes.
const globalForMetrics = globalThis as typeof globalThis & {
  __skynetMetricsRegistry?: Registry;
};

function createRegistry(): Registry {
  const registry = new Registry();

  // Tag every series with a default `process` label (#167) so the web,
  // worker, ws and ethstats processes — which all import this module and
  // register the same metric names — can be told apart when Prometheus
  // scrapes each of them as a separate job (#501). Standalone processes set
  // METRICS_PROCESS_LABEL before importing this module (see worker.ts).
  registry.setDefaultLabels({
    process: process.env.METRICS_PROCESS_LABEL || 'web',
  });

  // Collect Node.js default metrics (event loop lag, heap, GC, etc.)
  collectDefaultMetrics({ register: registry, prefix: 'skynet_nodejs_' });

  return registry;
}

export const metricsRegistry: Registry =
  globalForMetrics.__skynetMetricsRegistry ??
  (globalForMetrics.__skynetMetricsRegistry = createRegistry());

// ── Idempotent metric factories (#786) ────────────────────────────────────────
// The registry above lives on globalThis so it survives module re-evaluation.
// The metrics themselves used to be constructed unconditionally at module
// scope, which meant a second evaluation of this module in the same process
// re-registered names the surviving registry already held, and prom-client
// threw:
//
//   Error: A metric with the name skynet_http_request_duration_ms has already
//          been registered.
//
// Because the throw happens during module init it takes out every route that
// transitively imports this file — an outage, not a degraded metric. A second
// evaluation is easy to trigger: anything reachable from the Next.js
// instrumentation hook, middleware, or another entrypoint is bundled into a
// separate webpack runtime with its own module instance.
//
// These factories return the already-registered metric instead of constructing
// a duplicate, so importing this module from any number of runtimes is safe.
// Note the cast is sound: names are unique per metric kind in this file, so a
// hit on `getSingleMetric` is always the same kind it was registered as.

function histogram<T extends string>(cfg: HistogramConfiguration<T>): Histogram<T> {
  return (
    (metricsRegistry.getSingleMetric(cfg.name) as Histogram<T> | undefined) ??
    new Histogram(cfg)
  );
}

function counter<T extends string>(cfg: CounterConfiguration<T>): Counter<T> {
  return (
    (metricsRegistry.getSingleMetric(cfg.name) as Counter<T> | undefined) ??
    new Counter(cfg)
  );
}

function gauge<T extends string>(cfg: GaugeConfiguration<T>): Gauge<T> {
  return (
    (metricsRegistry.getSingleMetric(cfg.name) as Gauge<T> | undefined) ??
    new Gauge(cfg)
  );
}

// ── HTTP request duration ──────────────────────────────────────────────────────
export const httpRequestDuration = histogram({
  name: 'skynet_http_request_duration_ms',
  help: 'HTTP request duration in milliseconds',
  labelNames: ['route', 'method', 'status'] as const,
  buckets: [10, 25, 50, 100, 200, 500, 1000, 2000, 5000],
  registers: [metricsRegistry],
});

// ── DB query duration ──────────────────────────────────────────────────────────
export const dbQueryDuration = histogram({
  name: 'skynet_db_query_duration_ms',
  help: 'Database query duration in milliseconds',
  labelNames: ['query'] as const,
  buckets: [1, 5, 10, 25, 50, 100, 250, 500, 1000],
  registers: [metricsRegistry],
});

// ── Cache hit / miss ───────────────────────────────────────────────────────────
export const cacheRequests = counter({
  name: 'skynet_cache_requests_total',
  help: 'Total cache lookups by key prefix and result',
  labelNames: ['key_prefix', 'result'] as const,
  registers: [metricsRegistry],
});

// ── HTTP request count by status ───────────────────────────────────────────────
export const httpRequestsTotal = counter({
  name: 'skynet_http_requests_total',
  help: 'Total HTTP requests',
  labelNames: ['route', 'method', 'status'] as const,
  registers: [metricsRegistry],
});

// ── Error count by type ────────────────────────────────────────────────────────
export const errorsTotal = counter({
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

// ── Ethstats ingest events (#501) ──────────────────────────────────────────────
export const ethstatsEvents = counter({
  name: 'skynet_ethstats_events_total',
  help: 'Total ethstats WS events processed, by event type',
  labelNames: ['event'] as const,
  registers: [metricsRegistry],
});

/**
 * Event names come from node-controlled wire frames — treat them as hostile.
 * Only allowlisted events get their own label value; everything else folds
 * into 'other' so a rogue node cannot mint unbounded label cardinality.
 */
const ETHSTATS_EVENT_ALLOWLIST = new Set([
  'hello',
  'block',
  'stats',
  'pending',
  'latency',
  'history',
  'node-ping',
]);

export function recordEthstatsEvent(event: string): void {
  ethstatsEvents.labels(ETHSTATS_EVENT_ALLOWLIST.has(event) ? event : 'other').inc();
}

// ── Dashboard WebSocket server (#501) ──────────────────────────────────────────
export const wsConnections = gauge({
  name: 'skynet_ws_connections',
  help: 'Currently open dashboard WebSocket client connections',
  registers: [metricsRegistry],
});

export const wsBroadcasts = counter({
  name: 'skynet_ws_broadcasts_total',
  help: 'Total channel broadcasts sent by the dashboard WS server',
  labelNames: ['channel'] as const,
  registers: [metricsRegistry],
});

export function setWsConnections(count: number): void {
  wsConnections.set(count);
}

/** Channel names are server-internal constants (ws-acl), safe as labels. */
export function recordWsBroadcast(channel: string): void {
  wsBroadcasts.labels(channel).inc();
}

// ── DB connection pool (#501) ──────────────────────────────────────────────────
export const dbPoolClients = gauge({
  name: 'skynet_db_pool_clients',
  help: 'PostgreSQL pool clients by state (dashboard process)',
  labelNames: ['state'] as const,
  registers: [metricsRegistry],
});

export function recordDbPoolStats(total: number, idle: number, waiting: number): void {
  dbPoolClients.labels('total').set(total);
  dbPoolClients.labels('idle').set(idle);
  dbPoolClients.labels('waiting').set(waiting);
}

// ── Alert engine (#501) ────────────────────────────────────────────────────────
export const alertsFired = counter({
  name: 'skynet_alerts_fired_total',
  help: 'Total alerts fired by the canonical alert engine',
  labelNames: ['severity'] as const,
  registers: [metricsRegistry],
});

export const alertEngineRuns = counter({
  name: 'skynet_alert_engine_runs_total',
  help: 'Total alert engine evaluation runs',
  labelNames: ['result'] as const,
  registers: [metricsRegistry],
});

/** Severity is the fixed union 'critical' | 'warning' | 'info'. */
export function recordAlertFired(severity: string): void {
  alertsFired.labels(severity).inc();
}

export function recordAlertEngineRun(ok: boolean): void {
  alertEngineRuns.labels(ok ? 'ok' : 'error').inc();
}

// ── Synthetic RPC probes (#501) ────────────────────────────────────────────────
export const rpcProbes = counter({
  name: 'skynet_rpc_probes_total',
  help: 'Total synthetic RPC probe attempts',
  labelNames: ['endpoint', 'region', 'result'] as const,
  registers: [metricsRegistry],
});

export const rpcProbeDuration = histogram({
  name: 'skynet_rpc_probe_duration_ms',
  help: 'Synthetic RPC probe latency in milliseconds',
  labelNames: ['endpoint', 'region'] as const,
  buckets: [50, 100, 250, 500, 1000, 2500, 5000, 10000],
  registers: [metricsRegistry],
});

/**
 * Endpoint/region come from operator env config (bounded set), not from
 * node-reported data, so they are safe as labels.
 */
export function recordRpcProbe(
  endpoint: string,
  region: string,
  ok: boolean,
  latencyMs: number | null
): void {
  rpcProbes.labels(endpoint, region, ok ? 'ok' : 'error').inc();
  if (latencyMs !== null && Number.isFinite(latencyMs)) {
    rpcProbeDuration.labels(endpoint, region).observe(latencyMs);
  }
}

// ── Stall predictions (#501) ───────────────────────────────────────────────────
export const stallPredictions = counter({
  name: 'skynet_stall_predictions_total',
  help: 'Total stall-risk predictions recorded, by level',
  labelNames: ['level'] as const,
  registers: [metricsRegistry],
});

/** Level is the fixed union 'watch' | 'predicted'. */
export function recordStallPrediction(level: string): void {
  stallPredictions.labels(level).inc();
}

// ── Disk-full ETA predictions (#426, ADR-004) ──────────────────────────────
export const diskFullPredictions = counter({
  name: 'skynet_disk_full_predictions_total',
  help: 'Total disk-full ETA predictions recorded, by level',
  labelNames: ['level'] as const,
  registers: [metricsRegistry],
});

/** Level is the fixed union 'watch' | 'predicted'. */
export function recordDiskFullPrediction(level: string): void {
  diskFullPredictions.labels(level).inc();
}

// ── SkyNet self-monitoring (#690) ────────────────────────────────────────────
export const wsQueueDepth = gauge({
  name: 'skynet_ws_queue_depth_bytes',
  help: 'Sum of bufferedAmount across all connected dashboard WebSocket clients',
  registers: [metricsRegistry],
});

export const collectorCycles = counter({
  name: 'skynet_collector_cycles_total',
  help: 'Total metrics-collection cycles completed by the SkyNet collector',
  registers: [metricsRegistry],
});

export const collectorErrors = counter({
  name: 'skynet_collector_errors_total',
  help: 'Total per-node metrics-collection failures in the SkyNet collector',
  registers: [metricsRegistry],
});

/** Called by ws-server after each broadcast tick. */
export function setWsQueueDepth(bytes: number): void {
  wsQueueDepth.set(bytes);
}

// ── Bridge invariant monitoring (#747) ───────────────────────────────────────
export const bridgeParityRatio = gauge({
  name: 'skynet_bridge_parity_ratio',
  help: 'Minted representation / locked collateral per watched bridge (1.0 = parity)',
  labelNames: ['bridge'] as const,
  registers: [metricsRegistry],
});

export const bridgeInvariantBreaches = counter({
  name: 'skynet_bridge_invariant_breaches_total',
  help: 'Total bridge invariant breaches detected (parity ratio outside the tolerance band)',
  labelNames: ['bridge'] as const,
  registers: [metricsRegistry],
});

/**
 * Bridge label comes from operator-configured watch rows (bounded set), not
 * from node-reported data, so it is safe as a label. Infinity (zero locked
 * collateral with nonzero minted supply) is exported as +Inf, which
 * Prometheus represents fine and which any ratio alert threshold catches.
 */
export function recordBridgeParity(bridge: string, ratio: number): void {
  bridgeParityRatio.labels(bridge).set(ratio);
}

export function recordBridgeInvariantBreach(bridge: string): void {
  bridgeInvariantBreaches.labels(bridge).inc();
}

// ── Chain reorg depth (#1144) ────────────────────────────────────────────────
export const chainReorgDepthMax = gauge({
  name: 'chain_reorg_depth_max',
  help: 'Deepest chain reorg recorded by this process, per chain',
  labelNames: ['chain_id'] as const,
  registers: [metricsRegistry],
});

const reorgDepthSeen = new Map<number, number>();
export function setReorgDepthMax(chainId: number, depth: number): void {
  if (depth > (reorgDepthSeen.get(chainId) ?? 0)) {
    reorgDepthSeen.set(chainId, depth);
    chainReorgDepthMax.labels(String(chainId)).set(depth);
  }
}

export function recordCollectorCycle(): void {
  collectorCycles.inc();
}

export function recordCollectorErrors(count: number): void {
  if (count > 0) collectorErrors.inc(count);
}

// ── Ingestion dedup + per-tenant quotas (#732) ───────────────────────────────
export const ingestDuplicates = counter({
  name: 'skynet_ingest_duplicates_total',
  help: 'Telemetry deliveries acknowledged as duplicates via idempotency key (not stored again)',
  registers: [metricsRegistry],
});

export const ingestQuotaRejections = counter({
  name: 'skynet_ingest_quota_rejections_total',
  help: 'Ingestion requests rejected for exceeding a per-API-key quota',
  labelNames: ['reason'] as const,
  registers: [metricsRegistry],
});

export const ingestActiveSeries = gauge({
  name: 'skynet_ingest_active_series',
  help: 'Active series per API key within the sliding usage window',
  labelNames: ['key_fingerprint'] as const,
  registers: [metricsRegistry],
});

/** Reason is the fixed union 'samples_per_sec' | 'active_series'. */
export function recordIngestQuotaRejection(reason: string): void {
  ingestQuotaRejections.labels(reason).inc();
}

export function recordIngestDuplicateDelivery(): void {
  ingestDuplicates.inc();
}

/**
 * Key fingerprints are SHA-256 truncations of operator-provisioned API keys
 * (bounded set), never node-controlled input, so they are safe as labels.
 */
export function setIngestActiveSeries(keyFingerprint: string, count: number): void {
  ingestActiveSeries.labels(keyFingerprint).set(count);
}

// ── Masternode missed-seal streak / solo misses (#1169) ──────────────────────
// Address labels come from the epoch masternode set (bounded, ~108), never
// from node-reported free text.
export const masternodeMissedSealStreak = gauge({
  name: 'skynet_masternode_missed_seal_streak',
  help: 'Consecutive most-recent epochs in which the masternode missed at least one seal (network-wide epochs skipped)',
  labelNames: ['address'] as const,
  registers: [metricsRegistry],
});

export const masternodeSoloMissEpochs = gauge({
  name: 'skynet_masternode_solo_miss_epochs',
  help: 'Epochs in the window where only this masternode (not the network) missed seals',
  labelNames: ['address'] as const,
  registers: [metricsRegistry],
});

// ── Per-masternode empty-block proposals (#1176) ─────────────────────────────
// Address labels come from observed block producers (bounded, ~108).
export const emptyBlockGauge = gauge({
  name: 'skynet_masternode_empty_blocks',
  help: 'Blocks with zero transactions proposed by the masternode in the window (24h, 7d)',
  labelNames: ['address', 'window'] as const,
  registers: [metricsRegistry],
});

/** Replace both gauges with the current per-masternode values (drops stale label sets). */
export function setMissedSealGauges(
  rows: Array<{ address: string; streak: number; soloMissEpochs: number }>
): void {
  masternodeMissedSealStreak.reset();
  masternodeSoloMissEpochs.reset();
  for (const r of rows) {
    masternodeMissedSealStreak.labels(r.address).set(r.streak);
    masternodeSoloMissEpochs.labels(r.address).set(r.soloMissEpochs);
  }
}

// ── Per-masternode consensus series (#1164) ──────────────────────────────────
// Names match the selectors in lib/prometheus.ts. Label cardinality: `address`
// only, and only for the latest-epoch masternode set (active + standby +
// penalized), capped by METRICS_MASTERNODE_MAX in lib/masternode-metrics.ts.
// Populated only when METRICS_MASTERNODE_ENABLED=true; absent data is omitted,
// never exported as 0. xdc_masternode_balance_xdc is registered for the
// consumer's name but has no data source yet, so it exports no samples.
const mnGauge = (name: string, help: string) =>
  gauge({ name, help, labelNames: ['address'] as const, registers: [metricsRegistry] });

export const masternodeGauges = {
  signingRate: mnGauge('xdc_masternode_signing_rate', 'Seal rate in percent (0-100) over the latest epoch with sealing stats'),
  stakeXdc: mnGauge('xdc_masternode_stake_xdc', 'Masternode stake in XDC (latest snapshot)'),
  balanceXdc: mnGauge('xdc_masternode_balance_xdc', 'Masternode wallet balance in XDC (no producer yet; no samples)'),
  rewardsTotal: mnGauge('xdc_masternode_rewards_total', 'Lifetime recorded rewards in XDC (reward ledger)'),
  penalties: mnGauge('xdc_masternode_penalties', 'Lifetime penalized events recorded for the masternode'),
  status: mnGauge('xdc_masternode_status', 'Masternode status: 1 active, 0 standby, -1 penalized'),
  roundTimeouts: mnGauge('xdc_masternode_round_timeouts', 'Missed (timed-out) sealing slots in the latest epoch with sealing stats'),
  epoch: mnGauge('xdc_masternode_epoch', 'Epoch of the snapshot the masternode series were read from'),
};

export const chainEpochNumber = gauge({
  name: 'xdc_chain_epoch_number',
  help: 'Current XDPoS epoch number (latest masternode snapshot)',
  registers: [metricsRegistry],
});
export const chainRound = gauge({
  name: 'xdc_chain_round',
  help: 'Current XDPoS v2 round (latest masternode snapshot)',
  registers: [metricsRegistry],
});

export interface MasternodeSeriesRow {
  address: string;
  status?: number;
  stakeXdc?: number;
  rewardsTotal?: number;
  penalties?: number;
  signingRate?: number;
  roundTimeouts?: number;
  epoch?: number;
}

/** Replace all per-masternode series (drops stale label sets). Undefined fields emit nothing. */
export function setMasternodeSeries(
  rows: MasternodeSeriesRow[],
  chain: { epoch?: number | null; round?: number | null } = {}
): void {
  for (const g of Object.values(masternodeGauges)) g.reset();
  chainEpochNumber.reset();
  chainRound.reset();
  const put = (g: Gauge<'address'>, a: string, v: number | undefined) => {
    if (v !== undefined && Number.isFinite(v)) g.labels(a).set(v);
  };
  for (const r of rows) {
    put(masternodeGauges.status, r.address, r.status);
    put(masternodeGauges.stakeXdc, r.address, r.stakeXdc);
    put(masternodeGauges.rewardsTotal, r.address, r.rewardsTotal);
    put(masternodeGauges.penalties, r.address, r.penalties);
    put(masternodeGauges.signingRate, r.address, r.signingRate);
    put(masternodeGauges.roundTimeouts, r.address, r.roundTimeouts);
    put(masternodeGauges.epoch, r.address, r.epoch);
  }
  if (chain.epoch != null) chainEpochNumber.set(chain.epoch);
  if (chain.round != null) chainRound.set(chain.round);
}
