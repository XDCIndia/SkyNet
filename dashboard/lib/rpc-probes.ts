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
 * Issue #686: beyond JSON-RPC methods the runner also executes TCP port
 * reachability checks (RPC_PROBE_TCP_CHECKS, comma-separated host:port) and
 * HTTP keyword/substring assertions (RPC_PROBE_KEYWORD_CHECKS, comma-separated
 * url|keyword; prefix the keyword with '!' to assert absence). Both check
 * types persist to the same rpc_probe_results table (method column carries
 * 'tcp_connect' / 'http_keyword') and raise deduped rows in skynet.alerts
 * while failing, resolved on recovery.
 *
 * Endpoint strings returned by the nodes are treated as hostile: block
 * numbers are parsed defensively and error strings are truncated before
 * being stored.
 */

import net from 'net';

import { env } from './env';
import { recordRpcProbe } from './metrics';
import { parseUrlList, setEndpointHealth } from './rpc-endpoint-pool';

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

  // #1142: chain env values may be comma-separated lists; probe every entry.
  const candidates = [
    ...fromEnvList,
    ...parseUrlList(env.XDC_RPC_URL),
    ...parseUrlList(env.RPC_URL),
    ...parseUrlList(env.XDC_APOTHEM_RPC_URL),
    ...DEFAULT_RPC_ENDPOINTS,
  ];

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
// TCP + keyword checks (#686)
// ─────────────────────────────────────────────────────────────

/** Method label persisted for TCP reachability check rows. */
export const TCP_CHECK_METHOD = 'tcp_connect';
/** Method label persisted for HTTP keyword assertion check rows. */
export const KEYWORD_CHECK_METHOD = 'http_keyword';

/** A TCP port reachability check against host:port. */
export interface TcpCheckSpec {
  host: string;
  port: number;
}

/** An HTTP keyword/substring assertion against a response body. */
export interface KeywordCheckSpec {
  url: string;
  keyword: string;
  /** true = body must contain keyword; false = body must NOT contain it. */
  mustContain: boolean;
}

const HOST_RE = /^[a-zA-Z0-9]([a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?$/;
const MAX_KEYWORD_LENGTH = 256;
/** Bodies are truncated before assertion to bound memory on hostile endpoints. */
export const MAX_KEYWORD_BODY_BYTES = 1024 * 1024;

/**
 * Resolve TCP port checks (#686): RPC_PROBE_TCP_CHECKS is a comma-separated
 * list of host:port entries. Malformed entries are dropped.
 */
export function getTcpChecks(): TcpCheckSpec[] {
  const specs: TcpCheckSpec[] = [];
  for (const entry of (process.env.RPC_PROBE_TCP_CHECKS ?? '').split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const idx = trimmed.lastIndexOf(':');
    if (idx <= 0) continue;
    const host = trimmed.slice(0, idx);
    const port = Number.parseInt(trimmed.slice(idx + 1), 10);
    if (!HOST_RE.test(host)) continue;
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    if (!specs.some((s) => s.host === host && s.port === port)) specs.push({ host, port });
  }
  return specs;
}

/**
 * Resolve HTTP keyword assertions (#686): RPC_PROBE_KEYWORD_CHECKS is a
 * comma-separated list of url|keyword entries. A '!' prefix on the keyword
 * inverts the assertion (body must NOT contain the substring). Only http(s)
 * URLs are accepted; malformed entries are dropped.
 */
export function getKeywordChecks(): KeywordCheckSpec[] {
  const specs: KeywordCheckSpec[] = [];
  for (const entry of (process.env.RPC_PROBE_KEYWORD_CHECKS ?? '').split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const idx = trimmed.indexOf('|');
    if (idx <= 0 || idx === trimmed.length - 1) continue;
    const url = trimmed.slice(0, idx).trim();
    let keyword = trimmed.slice(idx + 1);
    let mustContain = true;
    if (keyword.startsWith('!')) {
      mustContain = false;
      keyword = keyword.slice(1);
    }
    if (!isValidHttpUrl(url)) continue;
    if (keyword.length === 0 || keyword.length > MAX_KEYWORD_LENGTH) continue;
    if (!specs.some((s) => s.url === url && s.keyword === keyword && s.mustContain === mustContain)) {
      specs.push({ url, keyword, mustContain });
    }
  }
  return specs;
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
// TCP + keyword probers (#686)
// ─────────────────────────────────────────────────────────────

/**
 * Injectable TCP dialer: resolves once a connection to host:port is
 * established, rejects on error or timeout. The default uses net.connect.
 */
export type TcpConnectFn = (target: {
  host: string;
  port: number;
  timeoutMs: number;
}) => Promise<void>;

export const defaultTcpConnect: TcpConnectFn = ({ host, port, timeoutMs }) =>
  new Promise<void>((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('timeout'));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.end();
      resolve();
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    });
  });

/**
 * TCP port reachability check (#686): ok when a connection to host:port is
 * established within the timeout. Never throws.
 */
export async function probeTcpPort(
  spec: TcpCheckSpec,
  region: string,
  connectImpl: TcpConnectFn = defaultTcpConnect,
  timeoutMs: number = DEFAULT_PROBE_TIMEOUT_MS
): Promise<ProbeResult> {
  const started = Date.now();
  const base: ProbeResult = {
    endpointUrl: `${spec.host}:${spec.port}`,
    region,
    method: TCP_CHECK_METHOD,
    ok: false,
    latencyMs: null,
    blockNumber: null,
    error: null,
  };

  try {
    await connectImpl({ host: spec.host, port: spec.port, timeoutMs });
    base.latencyMs = Date.now() - started;
    base.ok = true;
    return base;
  } catch (err: any) {
    base.latencyMs = Date.now() - started;
    base.error = sanitizeError(err?.code ?? err);
    return base;
  }
}

/**
 * HTTP keyword/substring assertion (#686): GETs the URL and asserts the
 * response body contains (or, when mustContain is false, does not contain)
 * the configured keyword. The body is truncated at MAX_KEYWORD_BODY_BYTES
 * before the assertion. Never throws.
 */
export async function probeHttpKeyword(
  spec: KeywordCheckSpec,
  region: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = DEFAULT_PROBE_TIMEOUT_MS
): Promise<ProbeResult> {
  const started = Date.now();
  const base: ProbeResult = {
    endpointUrl: spec.url,
    region,
    method: KEYWORD_CHECK_METHOD,
    ok: false,
    latencyMs: null,
    blockNumber: null,
    error: null,
  };

  try {
    const res = await fetchImpl(spec.url, {
      method: 'GET',
      headers: { Accept: '*/*' },
      signal: AbortSignal.timeout(timeoutMs),
    });

    base.latencyMs = Date.now() - started;

    if (!res.ok) {
      base.error = `HTTP ${res.status}`;
      return base;
    }

    const body = (await res.text().catch(() => '')).slice(0, MAX_KEYWORD_BODY_BYTES);
    const found = body.includes(spec.keyword);
    if (spec.mustContain && !found) {
      base.error = 'keyword_missing';
      return base;
    }
    if (!spec.mustContain && found) {
      base.error = 'keyword_present';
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

// #686 — deduped alerts for failing TCP / keyword checks (same
// fingerprint-upsert convention as explorer-watchdog / heartbeat-monitors).
const ALERT_UPSERT_SQL = `
  INSERT INTO skynet.alerts
    (severity, title, message, status, fingerprint, triggered_at)
  VALUES ($1, $2, $3, 'active', $4, NOW())
  ON CONFLICT (fingerprint) DO UPDATE SET
    message = EXCLUDED.message, triggered_at = NOW(), status = 'active'
`;

const ALERT_RESOLVE_SQL = `
  UPDATE skynet.alerts
     SET status = 'resolved', resolved_at = NOW()
   WHERE fingerprint = $1 AND status = 'active'
`;

function checkFingerprint(r: ProbeResult): string {
  return `synthetic-check-${r.method}-${r.endpointUrl}`.slice(0, 255);
}

/**
 * Raise (or keep fresh) a deduped alert for a failing TCP/keyword check, and
 * resolve it once the check passes again. Never throws — the alerts table
 * may not exist yet on older databases.
 */
async function syncCheckAlert(
  r: ProbeResult,
  queryFn: QueryFn,
  log?: { warn(message: string, meta?: Record<string, unknown>): void }
): Promise<void> {
  const fingerprint = checkFingerprint(r);
  try {
    if (r.ok) {
      await queryFn(ALERT_RESOLVE_SQL, [fingerprint]);
      return;
    }
    const isTcp = r.method === TCP_CHECK_METHOD;
    const severity = isTcp ? 'critical' : 'warning';
    const title = isTcp
      ? `TCP port unreachable: ${r.endpointUrl}`
      : `Keyword assertion failed: ${r.endpointUrl}`;
    const message = isTcp
      ? `Synthetic TCP check could not connect to ${r.endpointUrl} (region ${r.region}): ${r.error ?? 'unknown error'}.`
      : `Synthetic keyword check against ${r.endpointUrl} (region ${r.region}) failed: ${r.error ?? 'unknown error'}.`;
    await queryFn(ALERT_UPSERT_SQL, [severity, title, message, fingerprint]);
  } catch (err: any) {
    log?.warn('[RpcProbes] Failed to sync synthetic-check alert', {
      message: err?.message ?? String(err),
      code: err?.code,
    });
  }
}

/**
 * Run one probe cycle across all configured endpoints and methods (#702),
 * plus TCP port and keyword checks (#686), and persist results. DB, fetch
 * and the TCP dialer are injectable for tests. Never throws.
 */
export async function runProbeCycle(deps: {
  queryFn: QueryFn;
  fetchImpl?: typeof fetch;
  tcpConnectImpl?: TcpConnectFn;
  log?: { warn(message: string, meta?: Record<string, unknown>): void };
}): Promise<ProbeResult[]> {
  const { queryFn, fetchImpl = fetch, tcpConnectImpl = defaultTcpConnect, log } = deps;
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
  // #686 — TCP reachability + keyword assertions run on the same schedule.
  for (const spec of getTcpChecks()) {
    tasks.push(probeTcpPort(spec, region, tcpConnectImpl, DEFAULT_PROBE_TIMEOUT_MS));
  }
  for (const spec of getKeywordChecks()) {
    tasks.push(probeHttpKeyword(spec, region, fetchImpl, DEFAULT_PROBE_TIMEOUT_MS));
  }
  const results = await Promise.all(tasks);

  // #1142: feed the failover pool's ranking with the freshest eth_blockNumber probes.
  setEndpointHealth(
    results
      .filter((r) => r.method === PROBE_METHOD)
      .map((r) => ({
        endpointUrl: r.endpointUrl,
        lastOk: r.ok,
        lastBlockNumber: r.blockNumber,
        avgLatencyMs: r.latencyMs,
      }))
  );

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

    // #686 — only TCP/keyword checks raise alerts; plain RPC probe failures
    // stay on the existing log/metrics path to avoid alert storms when a
    // public endpoint flaps.
    if (r.method === TCP_CHECK_METHOD || r.method === KEYWORD_CHECK_METHOD) {
      await syncCheckAlert(r, queryFn, log);
    }
  }

  return results;
}
