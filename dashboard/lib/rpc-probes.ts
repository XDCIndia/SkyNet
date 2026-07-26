/**
 * Synthetic RPC Probes — Issue #491
 *
 * Outside-in (Chainstack-style) probing of public XDC RPC endpoints.
 * A background job (services/rpc-probe-runner.ts) probes every configured
 * endpoint on a fixed interval and persists results to
 * skynet.rpc_probe_results (migration 108).
 *
 * Multi-region ready: every result is tagged with a region identifier
 * (RPC_PROBE_REGION, default 'local'). The initial deployment probes from
 * a single region; additional regions only need to run the same runner
 * with a distinct RPC_PROBE_REGION.
 *
 * Issue #702: each endpoint is probed with a set of RPC methods
 * (getProbeMethods(), default eth_blockNumber/eth_chainId/eth_gasPrice/
 * eth_syncing/net_version) so per-method volume/latency/error analytics can
 * be built on the same rpc_probe_results table.
 *
 * Endpoint strings returned by the nodes are treated as hostile: block
 * numbers are parsed defensively and error strings are truncated before
 * being stored.
 */

import { env } from './env';
import { recordRpcProbe } from './metrics';

// ─────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────

export interface ProbeResult {
  endpointUrl: string;
  region: string;
  method: string;
  ok: boolean;
  latencyMs: number | null;
  blockNumber: number | null;
  error: string | null;
}

export interface ProbeRow {
  endpoint_url: string;
  region: string;
  method: string;
  ts: string | Date;
  latency_ms: number | null;
  ok: boolean;
  error: string | null;
  block_number: number | string | null;
}

export interface EndpointHealth {
  endpointUrl: string;
  region: string;
  /** false when no probe data exists in the window ("probe unavailable") */
  available: boolean;
  total: number;
  okCount: number;
  uptimePct: number | null;
  avgLatencyMs: number | null;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  p99LatencyMs: number | null;
  lastProbeAt: string | null;
  lastOk: boolean | null;
  lastError: string | null;
  lastBlockNumber: number | null;
}

export const PROBE_METHOD = 'eth_blockNumber';
export const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
export const DEFAULT_PROBE_INTERVAL_MS = 60_000;

/** A single RPC method (+ params) exercised against every endpoint. */
export interface ProbeMethodSpec {
  method: string;
  params: unknown[];
}

/**
 * Methods probed per endpoint by default (#702). Kept cheap and widely
 * supported so public endpoints do not rate-limit the runner.
 */
export const DEFAULT_PROBE_METHODS: ProbeMethodSpec[] = [
  { method: 'eth_blockNumber', params: [] },
  { method: 'eth_chainId', params: [] },
  { method: 'eth_gasPrice', params: [] },
  { method: 'eth_syncing', params: [] },
  { method: 'net_version', params: [] },
];

const METHOD_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;

/** Known public XDC RPC endpoints — always probed. */
export const DEFAULT_RPC_ENDPOINTS = [
  'https://rpc.xdc.org',
  'https://erpc.xdcrpc.com',
  'https://new.xdcrpc.com',
];

// ─────────────────────────────────────────────────────────────
// Configuration
// ─────────────────────────────────────────────────────────────

function isValidHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Resolve the list of endpoints to probe:
 * RPC_PROBE_ENDPOINTS (comma-separated) first, then XDC_RPC_URL, then the
 * known public defaults. Duplicates and malformed entries are dropped.
 */
export function getProbeEndpoints(): string[] {
  const fromEnvList = (process.env.RPC_PROBE_ENDPOINTS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const candidates = [...fromEnvList, env.XDC_RPC_URL, ...DEFAULT_RPC_ENDPOINTS];

  const urls: string[] = [];
  for (const candidate of candidates) {
    if (!isValidHttpUrl(candidate)) continue;
    if (!urls.includes(candidate)) urls.push(candidate);
  }
  return urls;
}

/** Region tag attached to every probe result from this host. */
export function getProbeRegion(): string {
  const region = (process.env.RPC_PROBE_REGION ?? '').trim();
  return region.length > 0 ? region.slice(0, 64) : 'local';
}

/**
 * Resolve the set of RPC methods probed against every endpoint (#702):
 * RPC_PROBE_METHODS (comma-separated method names) overrides the defaults.
 * Malformed entries are dropped; if nothing valid remains the defaults are
 * used so the runner never goes silent.
 */
export function getProbeMethods(): ProbeMethodSpec[] {
  const fromEnv = (process.env.RPC_PROBE_METHODS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (fromEnv.length === 0) return DEFAULT_PROBE_METHODS;

  const specs: ProbeMethodSpec[] = [];
  for (const method of fromEnv) {
    if (!METHOD_NAME_RE.test(method)) continue;
    if (!specs.some((s) => s.method === method)) specs.push({ method, params: [] });
  }
  return specs.length > 0 ? specs : DEFAULT_PROBE_METHODS;
}

// ─────────────────────────────────────────────────────────────
// Probing
// ─────────────────────────────────────────────────────────────

/** Truncate hostile/verbose error text before persisting. */
function sanitizeError(err: unknown, maxLen = 300): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.slice(0, maxLen);
}

/** Parse a JSON-RPC hex quantity defensively; returns null when invalid. */
export function parseHexBlockNumber(value: unknown): number | null {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value)) return null;
  const n = Number.parseInt(value, 16);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Probe a single endpoint with one RPC method (default eth_blockNumber),
 * measuring wall-clock latency. Never throws — failures are reported as
 * { ok: false, error }.
 */
export async function probeEndpoint(
  endpointUrl: string,
  region: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = DEFAULT_PROBE_TIMEOUT_MS,
  methodSpec: ProbeMethodSpec = { method: PROBE_METHOD, params: [] }
): Promise<ProbeResult> {
  const started = Date.now();
  const base: ProbeResult = {
    endpointUrl,
    region,
    method: methodSpec.method,
    ok: false,
    latencyMs: null,
    blockNumber: null,
    error: null,
  };

  try {
    const res = await fetchImpl(endpointUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: methodSpec.method,
        params: methodSpec.params,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const latencyMs = Date.now() - started;
    base.latencyMs = latencyMs;

    if (!res.ok) {
      base.error = `HTTP ${res.status}`;
      return base;
    }

    const data: any = await res.json().catch(() => null);
    if (!data || typeof data !== 'object') {
      base.error = 'invalid_json';
      return base;
    }
    if (data.error) {
      const rpcMsg =
        typeof data.error === 'object' && data.error !== null
          ? String((data.error as any).message ?? 'rpc_error')
          : String(data.error);
      base.error = sanitizeError(rpcMsg);
      return base;
    }

    // Block height is only meaningful for eth_blockNumber; for every other
    // method any defined result counts as success.
    if (methodSpec.method === PROBE_METHOD) {
      const blockNumber = parseHexBlockNumber(data.result);
      if (blockNumber === null) {
        base.error = 'invalid_block_number';
        return base;
      }
      base.blockNumber = blockNumber;
    } else if (data.result === undefined || data.result === null) {
      base.error = 'missing_result';
      return base;
    }

    base.ok = true;
    return base;
  } catch (err: any) {
    base.latencyMs = Date.now() - started;
    base.error = sanitizeError(
      err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'timeout' : err
    );
    return base;
  }
}

// ─────────────────────────────────────────────────────────────
// Aggregation (unit-tested percentile math)
// ─────────────────────────────────────────────────────────────

/**
 * Nearest-rank percentile over a pre-sorted ascending array.
 * Returns null for an empty input.
 */
export function percentile(sortedAsc: number[], p: number): number | null {
  if (sortedAsc.length === 0) return null;
  if (p <= 0) return sortedAsc[0] ?? null;
  if (p >= 100) return sortedAsc[sortedAsc.length - 1] ?? null;
  const rank = Math.ceil((p / 100) * sortedAsc.length);
  return sortedAsc[Math.min(rank, sortedAsc.length) - 1] ?? null;
}

/**
 * Aggregate raw probe rows into per-endpoint/per-region health summaries.
 * Rows for endpoints without data are simply absent — callers merge with
 * getProbeEndpoints() to surface "probe unavailable" states.
 */
export function aggregateProbeRows(rows: ProbeRow[]): EndpointHealth[] {
  const groups = new Map<string, ProbeRow[]>();
  for (const row of rows) {
    const key = `${row.endpoint_url}${row.region}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(row);
  }

  const summaries: EndpointHealth[] = [];
  for (const group of groups.values()) {
    const first = group[0];
    if (!first) continue;
    const total = group.length;
    const okRows = group.filter((r) => r.ok);
    const latencies = okRows
      .map((r) => Number(r.latency_ms))
      .filter((n) => Number.isFinite(n))
      .sort((a, b) => a - b);

    // Rows arrive unordered from callers; find the most recent by ts.
    const latest = group.reduce((a, b) => (new Date(a.ts) >= new Date(b.ts) ? a : b));

    summaries.push({
      endpointUrl: first.endpoint_url,
      region: first.region,
      available: true,
      total,
      okCount: okRows.length,
      uptimePct: total > 0 ? Number(((okRows.length / total) * 100).toFixed(2)) : null,
      avgLatencyMs:
        latencies.length > 0
          ? Number((latencies.reduce((a, b) => a + b, 0) / latencies.length).toFixed(1))
          : null,
      p50LatencyMs: percentile(latencies, 50),
      p95LatencyMs: percentile(latencies, 95),
      p99LatencyMs: percentile(latencies, 99),
      lastProbeAt: new Date(latest.ts).toISOString(),
      lastOk: Boolean(latest.ok),
      lastError: latest.ok ? null : latest.error,
      lastBlockNumber:
        latest.block_number === null || latest.block_number === undefined
          ? null
          : Number(latest.block_number),
    });
  }

  // Stable ordering: endpoint URL, then region
  summaries.sort((a, b) =>
    a.endpointUrl === b.endpointUrl
      ? a.region.localeCompare(b.region)
      : a.endpointUrl.localeCompare(b.endpointUrl)
  );
  return summaries;
}

/** Merge aggregates with the configured endpoint list, marking missing data. */
export function mergeWithConfiguredEndpoints(
  aggregates: EndpointHealth[],
  endpoints: string[],
  region: string
): EndpointHealth[] {
  const byKey = new Map(aggregates.map((a) => [`${a.endpointUrl}${a.region}`, a]));
  const merged: EndpointHealth[] = [...aggregates];

  for (const endpointUrl of endpoints) {
    if (byKey.has(`${endpointUrl}${region}`)) continue;
    merged.push({
      endpointUrl,
      region,
      available: false,
      total: 0,
      okCount: 0,
      uptimePct: null,
      avgLatencyMs: null,
      p50LatencyMs: null,
      p95LatencyMs: null,
      p99LatencyMs: null,
      lastProbeAt: null,
      lastOk: null,
      lastError: null,
      lastBlockNumber: null,
    });
  }

  merged.sort((a, b) =>
    a.endpointUrl === b.endpointUrl
      ? a.region.localeCompare(b.region)
      : a.endpointUrl.localeCompare(b.endpointUrl)
  );
  return merged;
}

// ─────────────────────────────────────────────────────────────
// Probe cycle (used by the background runner)
// ─────────────────────────────────────────────────────────────

type QueryFn = (text: string, params?: unknown[]) => Promise<unknown>;

const INSERT_SQL = `
  INSERT INTO skynet.rpc_probe_results
    (region, endpoint_url, method, latency_ms, ok, error, block_number)
  VALUES ($1, $2, $3, $4, $5, $6, $7)
`;

/**
 * Run one probe cycle across all configured endpoints and methods (#702)
 * and persist results. DB and fetch are injectable for tests. Never throws.
 */
export async function runProbeCycle(deps: {
  queryFn: QueryFn;
  fetchImpl?: typeof fetch;
  log?: { warn(message: string, meta?: Record<string, unknown>): void };
}): Promise<ProbeResult[]> {
  const { queryFn, fetchImpl = fetch, log } = deps;
  const endpoints = getProbeEndpoints();
  const region = getProbeRegion();
  const methods = getProbeMethods();

  // Endpoints outer / methods inner keeps eth_blockNumber (the default first
  // method) as the first result per endpoint.
  const tasks: Array<Promise<ProbeResult>> = [];
  for (const endpointUrl of endpoints) {
    for (const methodSpec of methods) {
      tasks.push(probeEndpoint(endpointUrl, region, fetchImpl, DEFAULT_PROBE_TIMEOUT_MS, methodSpec));
    }
  }
  const results = await Promise.all(tasks);

  // #501: Prometheus probe series (endpoint/region are operator-configured,
  // bounded label sets).
  for (const r of results) {
    recordRpcProbe(r.endpointUrl, r.region, r.ok, r.latencyMs);
  }

  for (const r of results) {
    try {
      await queryFn(INSERT_SQL, [
        r.region,
        r.endpointUrl,
        r.method,
        r.latencyMs,
        r.ok,
        r.error,
        r.blockNumber,
      ]);
    } catch (err: any) {
      // Table may not exist yet (migration not applied) — warn once per row,
      // never crash the runner.
      log?.warn('[RpcProbes] Failed to persist probe result', {
        message: err?.message ?? String(err),
        code: err?.code,
      });
    }
  }

  return results;
}
