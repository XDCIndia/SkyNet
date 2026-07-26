/**
 * Per-Method RPC Request Analytics — Issue #702
 *
 * Aggregates the raw rows in skynet.rpc_probe_results (written by
 * lib/rpc-probes.ts) into per-method, per-upstream-endpoint statistics:
 * request volume, p50/p95/p99 latency and error counts split by the
 * Issue #702 error taxonomy (lib/rpc-error-taxonomy.ts).
 *
 * Pure functions over DB rows — the API route
 * (app/api/v1/network/rpc-analytics/route.ts) owns querying and auth.
 */

import { percentile, type ProbeRow } from './rpc-probes';
import {
  classifyRpcErrorText,
  emptyErrorClassCounts,
  type RpcErrorClass,
} from './rpc-error-taxonomy';

export interface MethodEndpointStats {
  method: string;
  endpointUrl: string;
  region: string;
  total: number;
  okCount: number;
  errorCount: number;
  errorRatePct: number | null;
  avgLatencyMs: number | null;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  p99LatencyMs: number | null;
  /** Error counts per taxonomy class; all classes always present. */
  errorsByClass: Record<RpcErrorClass, number>;
  lastError: string | null;
  lastErrorClass: RpcErrorClass | null;
  lastRequestAt: string | null;
}

export interface MethodTotals {
  method: string;
  endpointCount: number;
  total: number;
  okCount: number;
  errorCount: number;
  errorRatePct: number | null;
  avgLatencyMs: number | null;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  p99LatencyMs: number | null;
  errorsByClass: Record<RpcErrorClass, number>;
}

interface LatencySummary {
  avgLatencyMs: number | null;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  p99LatencyMs: number | null;
}

/** Latency stats over successful rows (errors often have no meaningful latency). */
function summarizeLatencies(rows: ProbeRow[]): LatencySummary {
  const latencies = rows
    .filter((r) => r.ok)
    .map((r) => Number(r.latency_ms))
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => a - b);

  return {
    avgLatencyMs:
      latencies.length > 0
        ? Number((latencies.reduce((a, b) => a + b, 0) / latencies.length).toFixed(1))
        : null,
    p50LatencyMs: percentile(latencies, 50),
    p95LatencyMs: percentile(latencies, 95),
    p99LatencyMs: percentile(latencies, 99),
  };
}

function errorBreakdown(rows: ProbeRow[]): Record<RpcErrorClass, number> {
  const counts = emptyErrorClassCounts();
  for (const row of rows) {
    if (row.ok) continue;
    counts[classifyRpcErrorText(row.error)] += 1;
  }
  return counts;
}

function errorRatePct(total: number, errorCount: number): number | null {
  return total > 0 ? Number(((errorCount / total) * 100).toFixed(2)) : null;
}

/**
 * Aggregate raw probe rows into per-(method, endpoint, region) statistics.
 * Rows for method/endpoint combinations without data are simply absent.
 */
export function aggregateMethodStats(rows: ProbeRow[]): MethodEndpointStats[] {
  const groups = new Map<string, ProbeRow[]>();
  for (const row of rows) {
    const key = `${row.method}${row.endpoint_url}${row.region}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(row);
  }

  const stats: MethodEndpointStats[] = [];
  for (const group of groups.values()) {
    const first = group[0];
    if (!first) continue;

    const errorRows = group.filter((r) => !r.ok);
    // Rows arrive unordered from callers; find the most recent by ts.
    const latest = group.reduce((a, b) => (new Date(a.ts) >= new Date(b.ts) ? a : b));

    stats.push({
      method: first.method,
      endpointUrl: first.endpoint_url,
      region: first.region,
      total: group.length,
      okCount: group.length - errorRows.length,
      errorCount: errorRows.length,
      errorRatePct: errorRatePct(group.length, errorRows.length),
      ...summarizeLatencies(group),
      errorsByClass: errorBreakdown(group),
      lastError: latest.ok ? null : latest.error,
      lastErrorClass: latest.ok ? null : classifyRpcErrorText(latest.error),
      lastRequestAt: new Date(latest.ts).toISOString(),
    });
  }

  // Stable ordering: method, then endpoint URL, then region
  stats.sort((a, b) =>
    a.method === b.method
      ? a.endpointUrl === b.endpointUrl
        ? a.region.localeCompare(b.region)
        : a.endpointUrl.localeCompare(b.endpointUrl)
      : a.method.localeCompare(b.method)
  );
  return stats;
}

/**
 * Roll up raw rows per method across all upstream endpoints, so the API can
 * answer "how is eth_gasPrice doing everywhere" without client-side merging.
 */
export function aggregateMethodTotals(rows: ProbeRow[]): MethodTotals[] {
  const groups = new Map<string, ProbeRow[]>();
  for (const row of rows) {
    if (!groups.has(row.method)) groups.set(row.method, []);
    groups.get(row.method)!.push(row);
  }

  const totals: MethodTotals[] = [];
  for (const [method, group] of groups) {
    const errorRows = group.filter((r) => !r.ok);
    totals.push({
      method,
      endpointCount: new Set(group.map((r) => r.endpoint_url)).size,
      total: group.length,
      okCount: group.length - errorRows.length,
      errorCount: errorRows.length,
      errorRatePct: errorRatePct(group.length, errorRows.length),
      ...summarizeLatencies(group),
      errorsByClass: errorBreakdown(group),
    });
  }

  totals.sort((a, b) => a.method.localeCompare(b.method));
  return totals;
}
