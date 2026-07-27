/**
 * RPC Capacity Metering — Issue #704
 *
 * Meters RPC capacity in compute units (CU):
 *
 *  1. CU weighting — every RPC method maps to a compute-unit weight
 *     (DEFAULT_CU_WEIGHTS, overridable via RPC_CU_WEIGHTS). Cheap reads
 *     (eth_blockNumber) cost 1 CU; heavy calls (eth_getLogs, debug_/trace_
 *     namespaces) cost more. computeUnitsFor() is the single source of truth.
 *
 *  2. Consumer attribution — metered events persisted to
 *     skynet.rpc_meter_events (migration 182) carry a consumer label
 *     (API-key id, integrator slug, …). aggregateConsumerUsage() rolls rows
 *     up per consumer with CU share and top methods.
 *
 *  3. Burn-rate alerts — evaluateBurnRate() compares the CU/hour rate in a
 *     window against a configured hourly budget (RPC_CU_BUDGET_PER_HOUR) and
 *     classifies severity ok/warning/critical. The ingest route upserts a
 *     deduped row in skynet.alerts (fingerprint BURN_RATE_ALERT_FINGERPRINT)
 *     while the burn rate is over budget, resolved on recovery.
 *
 *  4. Public latency leaderboard — buildLatencyLeaderboard() ranks probed
 *     public endpoints by p50 latency over the synthetic-probe rows
 *     (skynet.rpc_probe_results) with uptime, served by
 *     /api/v1/network/rpc-latency-leaderboard.
 *
 * Pure functions over rows — the API routes own querying and auth.
 */

import { percentile, TCP_CHECK_METHOD, KEYWORD_CHECK_METHOD, type ProbeRow } from './rpc-probes';

// ─────────────────────────────────────────────────────────────
// CU weighting
// ─────────────────────────────────────────────────────────────

export const DEFAULT_CU_WEIGHT = 1;
export const MAX_CU_WEIGHT = 10_000;

/**
 * Default method → CU weights. A trailing '_' entry (e.g. 'debug_') is a
 * namespace prefix matching every method that starts with it.
 */
export const DEFAULT_CU_WEIGHTS: Record<string, number> = {
  eth_blockNumber: 1,
  eth_chainId: 1,
  eth_syncing: 1,
  eth_gasPrice: 1,
  eth_getBalance: 2,
  eth_getTransactionCount: 2,
  eth_getBlockByNumber: 3,
  eth_getBlockByHash: 3,
  eth_getTransactionByHash: 3,
  eth_getTransactionReceipt: 3,
  eth_call: 5,
  eth_estimateGas: 5,
  eth_sendRawTransaction: 5,
  eth_getLogs: 20,
  eth_getStorageAt: 5,
  debug_: 50,
  trace_: 50,
};

const METHOD_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;

function isValidWeight(n: number): boolean {
  return Number.isFinite(n) && n >= 1 && n <= MAX_CU_WEIGHT && Number.isInteger(n);
}

/**
 * Resolve the effective CU weight table: RPC_CU_WEIGHTS (comma-separated
 * `method=weight` entries) overrides individual defaults. Malformed entries
 * are dropped; defaults remain for anything not overridden.
 */
export function getCuWeights(
  envValue: string | undefined = process.env.RPC_CU_WEIGHTS
): Record<string, number> {
  const weights: Record<string, number> = { ...DEFAULT_CU_WEIGHTS };
  for (const entry of (envValue ?? '').split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const idx = trimmed.lastIndexOf('=');
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const weight = Number.parseInt(trimmed.slice(idx + 1).trim(), 10);
    // Keys are either a method name or a namespace prefix ending in '_'.
    if (!METHOD_NAME_RE.test(key)) continue;
    if (!isValidWeight(weight)) continue;
    weights[key] = weight;
  }
  return weights;
}

/**
 * Compute units charged for one RPC call. Exact match wins, then the longest
 * namespace prefix (e.g. debug_traceTransaction → debug_), then the default.
 */
export function computeUnitsFor(
  method: string,
  weights: Record<string, number> = getCuWeights()
): number {
  const exact = weights[method];
  if (exact !== undefined) return exact;

  let best: number | null = null;
  let bestLen = 0;
  for (const key of Object.keys(weights)) {
    if (!key.endsWith('_') || key.length <= bestLen) continue;
    if (method.startsWith(key)) {
      best = weights[key] ?? null;
      bestLen = key.length;
    }
  }
  return best ?? DEFAULT_CU_WEIGHT;
}

// ─────────────────────────────────────────────────────────────
// Metered events (migration 182 — skynet.rpc_meter_events)
// ─────────────────────────────────────────────────────────────

/** One metered RPC call as ingested by POST /api/v1/network/rpc-capacity. */
export interface MeterEventInput {
  consumer: string;
  method: string;
  ok?: boolean;
  latencyMs?: number | null;
  endpointUrl?: string | null;
  ts?: string | Date;
}

/** Raw row shape of skynet.rpc_meter_events. */
export interface MeterEventRow {
  consumer: string;
  method: string;
  cu: number | string;
  ok: boolean;
  latency_ms: number | null;
  endpoint_url: string | null;
  ts: string | Date;
}

export const CONSUMER_NAME_RE = /^[a-zA-Z0-9_.:@-]{1,128}$/;
export const MAX_INGEST_BATCH = 500;

/**
 * Validate and normalise one ingested event. CU is always computed
 * server-side from the method — clients never get to name their price.
 * Returns null for invalid events (caller reports them as rejected).
 */
export function normalizeMeterEvent(
  input: unknown,
  weights: Record<string, number> = getCuWeights()
): { consumer: string; method: string; cu: number; ok: boolean; latencyMs: number | null; endpointUrl: string | null; ts: Date } | null {
  if (!input || typeof input !== 'object') return null;
  const e = input as Record<string, unknown>;

  const consumer = typeof e.consumer === 'string' ? e.consumer.trim() : '';
  if (!CONSUMER_NAME_RE.test(consumer)) return null;

  const method = typeof e.method === 'string' ? e.method : '';
  if (!METHOD_NAME_RE.test(method)) return null;

  let latencyMs: number | null = null;
  if (e.latencyMs !== undefined && e.latencyMs !== null) {
    const n = Number(e.latencyMs);
    if (!Number.isFinite(n) || n < 0 || n > 300_000) return null;
    latencyMs = Math.round(n);
  }

  let endpointUrl: string | null = null;
  if (typeof e.endpointUrl === 'string' && e.endpointUrl.length > 0) {
    try {
      const u = new URL(e.endpointUrl);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
      endpointUrl = u.toString().slice(0, 255);
    } catch {
      return null;
    }
  }

  let ts = new Date();
  if (e.ts !== undefined) {
    const parsed = new Date(e.ts as string);
    if (Number.isNaN(parsed.getTime())) return null;
    // Reject events timestamped far in the future (clock-skew tolerant).
    if (parsed.getTime() > Date.now() + 5 * 60_000) return null;
    ts = parsed;
  }

  return {
    consumer,
    method,
    cu: computeUnitsFor(method, weights),
    ok: e.ok !== false,
    latencyMs,
    endpointUrl,
    ts,
  };
}

// ─────────────────────────────────────────────────────────────
// Consumer attribution
// ─────────────────────────────────────────────────────────────

export interface MethodUsage {
  method: string;
  requests: number;
  errorCount: number;
  totalCu: number;
  avgCuPerRequest: number;
}

export interface ConsumerUsage {
  consumer: string;
  requests: number;
  errorCount: number;
  errorRatePct: number | null;
  totalCu: number;
  /** Share of all CU consumed in the window (0–100, 2dp). */
  cuSharePct: number;
  avgLatencyMs: number | null;
  /** Top 5 methods by CU consumed. */
  topMethods: MethodUsage[];
}

export function aggregateMethodUsage(rows: MeterEventRow[]): MethodUsage[] {
  const groups = new Map<string, { requests: number; errorCount: number; totalCu: number }>();
  for (const row of rows) {
    const g = groups.get(row.method) ?? { requests: 0, errorCount: 0, totalCu: 0 };
    g.requests += 1;
    if (!row.ok) g.errorCount += 1;
    g.totalCu += Number(row.cu) || 0;
    groups.set(row.method, g);
  }

  const usage: MethodUsage[] = [];
  for (const [method, g] of groups) {
    usage.push({
      method,
      requests: g.requests,
      errorCount: g.errorCount,
      totalCu: g.totalCu,
      avgCuPerRequest: g.requests > 0 ? Number((g.totalCu / g.requests).toFixed(2)) : 0,
    });
  }
  usage.sort((a, b) => b.totalCu - a.totalCu || a.method.localeCompare(b.method));
  return usage;
}

/**
 * Attribute CU consumption to consumers. Output is sorted by total CU
 * descending so the API surfaces the heaviest consumers first.
 */
export function aggregateConsumerUsage(rows: MeterEventRow[]): ConsumerUsage[] {
  const grandTotalCu = rows.reduce((sum, r) => sum + (Number(r.cu) || 0), 0);

  const groups = new Map<string, MeterEventRow[]>();
  for (const row of rows) {
    if (!groups.has(row.consumer)) groups.set(row.consumer, []);
    groups.get(row.consumer)!.push(row);
  }

  const usage: ConsumerUsage[] = [];
  for (const [consumer, group] of groups) {
    const totalCu = group.reduce((sum, r) => sum + (Number(r.cu) || 0), 0);
    const errorCount = group.filter((r) => !r.ok).length;
    const latencies = group
      .map((r) => Number(r.latency_ms))
      .filter((n) => Number.isFinite(n));

    usage.push({
      consumer,
      requests: group.length,
      errorCount,
      errorRatePct: group.length > 0 ? Number(((errorCount / group.length) * 100).toFixed(2)) : null,
      totalCu,
      cuSharePct: grandTotalCu > 0 ? Number(((totalCu / grandTotalCu) * 100).toFixed(2)) : 0,
      avgLatencyMs:
        latencies.length > 0
          ? Number((latencies.reduce((a, b) => a + b, 0) / latencies.length).toFixed(1))
          : null,
      topMethods: aggregateMethodUsage(group).slice(0, 5),
    });
  }

  usage.sort((a, b) => b.totalCu - a.totalCu || a.consumer.localeCompare(b.consumer));
  return usage;
}

// ─────────────────────────────────────────────────────────────
// Burn-rate alerts
// ─────────────────────────────────────────────────────────────

export type BurnRateSeverity = 'ok' | 'warning' | 'critical';

export interface BurnRateConfig {
  /** Sustainable CU budget per hour. */
  budgetCuPerHour: number;
  /** Ratio (rate / budget) at or above which severity is warning. */
  warningRatio: number;
  /** Ratio at or above which severity is critical. */
  criticalRatio: number;
}

export interface BurnRateStatus {
  severity: BurnRateSeverity;
  windowHours: number;
  totalCu: number;
  rateCuPerHour: number;
  budgetCuPerHour: number;
  /** rate / budget; null when no budget is configured. */
  ratio: number | null;
  topConsumers: Array<{ consumer: string; totalCu: number }>;
}

export const BURN_RATE_ALERT_FINGERPRINT = 'rpc-capacity-burn-rate';
export const DEFAULT_BUDGET_CU_PER_HOUR = 100_000;
export const DEFAULT_WARNING_RATIO = 1.0;
export const DEFAULT_CRITICAL_RATIO = 2.0;

/**
 * Resolve the burn-rate config from the environment:
 * RPC_CU_BUDGET_PER_HOUR, RPC_CU_BURN_WARNING_RATIO, RPC_CU_BURN_CRITICAL_RATIO.
 */
export function getBurnRateConfig(): BurnRateConfig {
  const budget = Number(process.env.RPC_CU_BUDGET_PER_HOUR);
  const warning = Number(process.env.RPC_CU_BURN_WARNING_RATIO);
  const critical = Number(process.env.RPC_CU_BURN_CRITICAL_RATIO);
  return {
    budgetCuPerHour: Number.isFinite(budget) && budget > 0 ? budget : DEFAULT_BUDGET_CU_PER_HOUR,
    warningRatio: Number.isFinite(warning) && warning > 0 ? warning : DEFAULT_WARNING_RATIO,
    criticalRatio:
      Number.isFinite(critical) && critical > 0 ? critical : DEFAULT_CRITICAL_RATIO,
  };
}

/**
 * Evaluate the CU burn rate over a window of metered events. Severity is
 * 'ok' below warningRatio × budget, 'warning' below criticalRatio × budget,
 * 'critical' at or above. Rows outside the window are ignored.
 */
export function evaluateBurnRate(
  rows: MeterEventRow[],
  config: BurnRateConfig = getBurnRateConfig(),
  windowHours = 1,
  now: Date = new Date()
): BurnRateStatus {
  const windowMs = Math.max(windowHours, 0.01) * 3_600_000;
  const cutoff = now.getTime() - windowMs;
  const inWindow = rows.filter((r) => new Date(r.ts).getTime() >= cutoff);

  const totalCu = inWindow.reduce((sum, r) => sum + (Number(r.cu) || 0), 0);
  const rateCuPerHour = Number((totalCu / (windowMs / 3_600_000)).toFixed(1));
  const ratio =
    config.budgetCuPerHour > 0
      ? Number((rateCuPerHour / config.budgetCuPerHour).toFixed(3))
      : null;

  let severity: BurnRateSeverity = 'ok';
  if (ratio !== null) {
    if (ratio >= config.criticalRatio) severity = 'critical';
    else if (ratio >= config.warningRatio) severity = 'warning';
  }

  const topConsumers = aggregateConsumerUsage(inWindow)
    .slice(0, 3)
    .map((c) => ({ consumer: c.consumer, totalCu: c.totalCu }));

  return {
    severity,
    windowHours,
    totalCu,
    rateCuPerHour,
    budgetCuPerHour: config.budgetCuPerHour,
    ratio,
    topConsumers,
  };
}

// ─────────────────────────────────────────────────────────────
// Public latency leaderboard
// ─────────────────────────────────────────────────────────────

export interface LeaderboardEntry {
  rank: number | null;
  endpointUrl: string;
  region: string;
  /** false when no probe data exists in the window (unranked). */
  available: boolean;
  probes: number;
  uptimePct: number | null;
  avgLatencyMs: number | null;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  p99LatencyMs: number | null;
}

/**
 * Rank endpoints by p50 latency (ascending — fastest first). Endpoints
 * without any successful probe are unranked and listed last. Non-RPC
 * synthetic checks (tcp_connect / http_keyword rows, #686) are ignored.
 */
export function buildLatencyLeaderboard(rows: ProbeRow[]): LeaderboardEntry[] {
  const rpcRows = rows.filter(
    (r) => r.method !== TCP_CHECK_METHOD && r.method !== KEYWORD_CHECK_METHOD
  );

  const groups = new Map<string, ProbeRow[]>();
  for (const row of rpcRows) {
    const key = `${row.endpoint_url}${row.region}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(row);
  }

  const entries: LeaderboardEntry[] = [];
  for (const group of groups.values()) {
    const first = group[0];
    if (!first) continue;
    const okRows = group.filter((r) => r.ok);
    const latencies = okRows
      .map((r) => Number(r.latency_ms))
      .filter((n) => Number.isFinite(n))
      .sort((a, b) => a - b);

    entries.push({
      rank: null,
      endpointUrl: first.endpoint_url,
      region: first.region,
      available: latencies.length > 0,
      probes: group.length,
      uptimePct:
        group.length > 0 ? Number(((okRows.length / group.length) * 100).toFixed(2)) : null,
      avgLatencyMs:
        latencies.length > 0
          ? Number((latencies.reduce((a, b) => a + b, 0) / latencies.length).toFixed(1))
          : null,
      p50LatencyMs: percentile(latencies, 50),
      p95LatencyMs: percentile(latencies, 95),
      p99LatencyMs: percentile(latencies, 99),
    });
  }

  entries.sort((a, b) => {
    if (a.available !== b.available) return a.available ? -1 : 1;
    if (a.available && b.available) {
      const d = (a.p50LatencyMs ?? Infinity) - (b.p50LatencyMs ?? Infinity);
      if (d !== 0) return d;
      // Tie-break on uptime so equally fast endpoints rank by reliability.
      return (b.uptimePct ?? 0) - (a.uptimePct ?? 0);
    }
    return a.endpointUrl.localeCompare(b.endpointUrl);
  });

  let rank = 0;
  for (const entry of entries) {
    entry.rank = entry.available ? ++rank : null;
  }
  return entries;
}
