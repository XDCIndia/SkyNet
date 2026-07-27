/**
 * API Per-Key Usage Metering — Issue #670
 *
 * Meters public-API usage per developer key:
 *
 *  1. Attribution — metered events persisted to skynet.api_usage_events
 *     (migration 202) carry a key label (API-key id, developer slug) — never
 *     the raw key, so the metering store holds no secrets. Events are
 *     reported via POST /api/v1/developer/usage by the gateway, the official
 *     SDKs (sdk/typescript, sdk/python), or any integrating proxy.
 *
 *  2. Aggregates — aggregateKeyUsage() rolls rows up per key with request
 *     counts, error rate, latency percentiles, usage share and top
 *     endpoints; aggregateEndpointUsage() gives the per-endpoint breakdown.
 *
 *  3. Monthly quota — evaluateQuota() compares each key's trailing-30-day
 *     request count against a configured monthly quota
 *     (API_USAGE_MONTHLY_QUOTA) and classifies severity
 *     ok/warning/critical. The ingest route upserts a deduped row in
 *     skynet.alerts (fingerprint QUOTA_ALERT_FINGERPRINT) while any key is
 *     over the warning ratio, resolved on recovery.
 *
 * Pure functions over rows — the API routes own querying and auth.
 */

import { percentile } from './rpc-probes';

// ─────────────────────────────────────────────────────────────
// Metered events (migration 202 — skynet.api_usage_events)
// ─────────────────────────────────────────────────────────────

/** Attribution label: API-key id or developer slug. Never the raw key. */
export const KEY_LABEL_RE = /^[a-zA-Z0-9_.:@-]{1,128}$/;

/** Max events accepted per POST /api/v1/developer/usage batch. */
export const MAX_INGEST_BATCH = 500;

const ENDPOINT_RE = /^\/[a-zA-Z0-9/_.:~@-]{0,255}$/;
const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

/** One metered API call as read back from skynet.api_usage_events. */
export interface UsageEventRow {
  key_label: string;
  endpoint: string;
  method: string;
  status_code: number;
  ok: boolean;
  latency_ms: number | null;
  ts: string;
}

/** Validated event ready for insertion. */
export interface NormalizedUsageEvent {
  ts: string;
  keyLabel: string;
  endpoint: string;
  method: string;
  statusCode: number;
  ok: boolean;
  latencyMs: number | null;
}

/**
 * Validate one raw ingest event. Returns null for malformed events — the
 * route rejects them individually and counts them in `rejected`.
 */
export function normalizeUsageEvent(raw: any): NormalizedUsageEvent | null {
  if (!raw || typeof raw !== 'object') return null;

  const keyLabel = typeof raw.keyLabel === 'string' ? raw.keyLabel.trim() : '';
  if (!KEY_LABEL_RE.test(keyLabel)) return null;

  const endpoint = typeof raw.endpoint === 'string' ? raw.endpoint.trim() : '';
  if (!ENDPOINT_RE.test(endpoint)) return null;

  const method = typeof raw.method === 'string' ? raw.method.trim().toUpperCase() : '';
  if (!HTTP_METHODS.has(method)) return null;

  const statusCode = Number(raw.statusCode);
  if (!Number.isInteger(statusCode) || statusCode < 100 || statusCode > 599) return null;

  let latencyMs: number | null = null;
  if (raw.latencyMs !== undefined && raw.latencyMs !== null) {
    const n = Number(raw.latencyMs);
    if (!Number.isFinite(n) || n < 0 || n > 3_600_000) return null;
    latencyMs = Math.round(n);
  }

  let ts = new Date().toISOString();
  if (raw.ts !== undefined && raw.ts !== null) {
    const parsed = new Date(raw.ts);
    if (Number.isNaN(parsed.getTime())) return null;
    ts = parsed.toISOString();
  }

  const ok = raw.ok === undefined ? statusCode < 400 : Boolean(raw.ok);

  return { ts, keyLabel, endpoint, method, statusCode, ok, latencyMs };
}

// ─────────────────────────────────────────────────────────────
// Aggregates
// ─────────────────────────────────────────────────────────────

export interface KeyUsageSummary {
  keyLabel: string;
  requests: number;
  errors: number;
  errorRate: number; // 0..1
  share: number; // 0..1 of all requests in the window
  avgLatencyMs: number | null;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  lastSeenAt: string | null;
  topEndpoints: { endpoint: string; requests: number }[];
}

export interface EndpointUsageSummary {
  endpoint: string;
  requests: number;
  errors: number;
  errorRate: number;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
}

function summarizeLatencies(rows: UsageEventRow[]): {
  avg: number | null;
  p50: number | null;
  p95: number | null;
} {
  const latencies = rows
    .map((r) => r.latency_ms)
    .filter((n): n is number => typeof n === 'number')
    .sort((a, b) => a - b);
  if (latencies.length === 0) return { avg: null, p50: null, p95: null };
  const avg = Math.round(latencies.reduce((s, n) => s + n, 0) / latencies.length);
  return { avg, p50: percentile(latencies, 50), p95: percentile(latencies, 95) };
}

/** Per-key rollup: counts, error rate, latency percentiles, top endpoints. */
export function aggregateKeyUsage(rows: UsageEventRow[]): KeyUsageSummary[] {
  const groups = new Map<string, UsageEventRow[]>();
  for (const row of rows) {
    const list = groups.get(row.key_label) ?? [];
    list.push(row);
    groups.set(row.key_label, list);
  }

  const total = rows.length;
  const summaries: KeyUsageSummary[] = [];
  for (const [keyLabel, group] of groups) {
    const errors = group.filter((r) => !r.ok).length;
    const { avg, p50, p95 } = summarizeLatencies(group);

    const byEndpoint = new Map<string, number>();
    let lastSeenAt: string | null = null;
    for (const r of group) {
      byEndpoint.set(r.endpoint, (byEndpoint.get(r.endpoint) ?? 0) + 1);
      if (lastSeenAt === null || r.ts > lastSeenAt) lastSeenAt = r.ts;
    }
    const topEndpoints = [...byEndpoint.entries()]
      .map(([endpoint, requests]) => ({ endpoint, requests }))
      .sort((a, b) => b.requests - a.requests || a.endpoint.localeCompare(b.endpoint))
      .slice(0, 5);

    summaries.push({
      keyLabel,
      requests: group.length,
      errors,
      errorRate: group.length === 0 ? 0 : errors / group.length,
      share: total === 0 ? 0 : group.length / total,
      avgLatencyMs: avg,
      p50LatencyMs: p50,
      p95LatencyMs: p95,
      lastSeenAt,
      topEndpoints,
    });
  }

  return summaries.sort((a, b) => b.requests - a.requests || a.keyLabel.localeCompare(b.keyLabel));
}

/** Per-endpoint rollup across all keys. */
export function aggregateEndpointUsage(rows: UsageEventRow[]): EndpointUsageSummary[] {
  const groups = new Map<string, UsageEventRow[]>();
  for (const row of rows) {
    const list = groups.get(row.endpoint) ?? [];
    list.push(row);
    groups.set(row.endpoint, list);
  }

  const summaries: EndpointUsageSummary[] = [];
  for (const [endpoint, group] of groups) {
    const errors = group.filter((r) => !r.ok).length;
    const { p50, p95 } = summarizeLatencies(group);
    summaries.push({
      endpoint,
      requests: group.length,
      errors,
      errorRate: group.length === 0 ? 0 : errors / group.length,
      p50LatencyMs: p50,
      p95LatencyMs: p95,
    });
  }

  return summaries.sort((a, b) => b.requests - a.requests || a.endpoint.localeCompare(b.endpoint));
}

// ─────────────────────────────────────────────────────────────
// Monthly quota
// ─────────────────────────────────────────────────────────────

export const QUOTA_ALERT_FINGERPRINT = 'api-usage-quota';

export interface QuotaConfig {
  /** Requests allowed per key per rolling 30 days. */
  monthlyQuota: number;
  /** severity=warning at usage >= warningRatio * quota. */
  warningRatio: number;
  /** severity=critical at usage >= criticalRatio * quota. */
  criticalRatio: number;
}

export function getQuotaConfig(
  env: NodeJS.ProcessEnv = process.env
): QuotaConfig {
  const monthlyQuota = Number(env.API_USAGE_MONTHLY_QUOTA);
  const warningRatio = Number(env.API_USAGE_QUOTA_WARNING_RATIO);
  const criticalRatio = Number(env.API_USAGE_QUOTA_CRITICAL_RATIO);
  return {
    monthlyQuota:
      Number.isFinite(monthlyQuota) && monthlyQuota > 0 ? Math.floor(monthlyQuota) : 1_000_000,
    warningRatio:
      Number.isFinite(warningRatio) && warningRatio > 0 ? warningRatio : 0.8,
    criticalRatio:
      Number.isFinite(criticalRatio) && criticalRatio > 0 ? criticalRatio : 1.0,
  };
}

export type QuotaSeverity = 'ok' | 'warning' | 'critical';

export interface KeyQuotaStatus {
  keyLabel: string;
  requests: number;
  quota: number;
  ratio: number;
  severity: QuotaSeverity;
}

export interface QuotaEvaluation {
  severity: QuotaSeverity;
  monthlyQuota: number;
  warningRatio: number;
  criticalRatio: number;
  keys: KeyQuotaStatus[]; // only keys at or above the warning ratio, worst first
}

/**
 * Evaluate trailing-30-day per-key request counts against the monthly quota.
 * `counts` maps key label → requests in the window. Keys under the warning
 * ratio are omitted from the result; severity is the worst across all keys.
 */
export function evaluateQuota(
  counts: Map<string, number>,
  config: QuotaConfig = getQuotaConfig()
): QuotaEvaluation {
  const keys: KeyQuotaStatus[] = [];
  let worst: QuotaSeverity = 'ok';

  for (const [keyLabel, requests] of counts) {
    const ratio = config.monthlyQuota === 0 ? 0 : requests / config.monthlyQuota;
    let severity: QuotaSeverity = 'ok';
    if (ratio >= config.criticalRatio) severity = 'critical';
    else if (ratio >= config.warningRatio) severity = 'warning';

    if (severity !== 'ok') {
      keys.push({ keyLabel, requests, quota: config.monthlyQuota, ratio, severity });
      if (severity === 'critical') worst = 'critical';
      else if (worst === 'ok') worst = 'warning';
    }
  }

  keys.sort((a, b) => b.ratio - a.ratio || a.keyLabel.localeCompare(b.keyLabel));

  return {
    severity: worst,
    monthlyQuota: config.monthlyQuota,
    warningRatio: config.warningRatio,
    criticalRatio: config.criticalRatio,
    keys,
  };
}
