/**
 * Multi-endpoint RPC pool (#1142). Pure ranking + failover over a
 * comma-separated URL list. No I/O here; the breaker check and the health
 * data are injected so this stays unit-testable.
 */
import type { EndpointHealth } from './rpc-probes';

export type PoolHealth = Pick<EndpointHealth, 'endpointUrl' | 'lastOk' | 'lastBlockNumber' | 'avgLatencyMs'>;

/** Split a comma-separated list; keeps only http(s) URLs, de-duplicated, order preserved. */
export function parseUrlList(raw: string | null | undefined): string[] {
  const out: string[] = [];
  for (const part of (raw ?? '').split(',')) {
    const s = part.trim();
    if (!s || out.includes(s)) continue;
    try {
      const u = new URL(s);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
    } catch {
      continue;
    }
    out.push(s);
  }
  return out;
}

/** Drop userinfo, query, fragment and path (API keys often live in the path). */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname && u.pathname !== '/' ? `${u.origin}/…` : u.origin;
  } catch {
    return '[invalid-url]';
  }
}

// Latest probe health, refreshed by runProbeCycle. Process-local.
let healthCache = new Map<string, PoolHealth>();
export function setEndpointHealth(rows: PoolHealth[]): void {
  healthCache = new Map(rows.map((r) => [r.endpointUrl, r]));
}
export function getEndpointHealth(): PoolHealth[] {
  return [...healthCache.values()];
}

const activeByKey = new Map<string, string>();
export function recordActiveEndpoint(key: string | number, url: string): void {
  activeByKey.set(String(key), url);
}
export function getActiveEndpoint(key: string | number): string | null {
  return activeByKey.get(String(key)) ?? null;
}

/**
 * Order endpoints: drop open-breaker ones; known-up before unknown before
 * known-down; then highest block, then lowest latency; ties keep config order.
 */
export function rankEndpoints(
  urls: string[],
  health: PoolHealth[] = getEndpointHealth(),
  isOpen: (url: string) => boolean = () => false
): string[] {
  const byUrl = new Map(health.map((h) => [h.endpointUrl, h]));
  const tier = (h?: PoolHealth) => (h?.lastOk === true ? 0 : h?.lastOk == null ? 1 : 2);
  return urls
    .map((url, i) => ({ url, i, h: byUrl.get(url) }))
    .filter((e) => !isOpen(e.url))
    .sort(
      (a, b) =>
        tier(a.h) - tier(b.h) ||
        (b.h?.lastBlockNumber ?? -1) - (a.h?.lastBlockNumber ?? -1) ||
        (a.h?.avgLatencyMs ?? Infinity) - (b.h?.avgLatencyMs ?? Infinity) ||
        a.i - b.i
    )
    .map((e) => e.url);
}

export function pickEndpoint(
  urls: string[],
  health?: PoolHealth[],
  isOpen?: (url: string) => boolean
): string | null {
  return rankEndpoints(urls, health, isOpen)[0] ?? null;
}

/**
 * Try `attempt` on each ranked endpoint once. `attempt` must throw on a
 * transport failure (moves on to the next endpoint) and return on success.
 * A single-URL list is called directly with no ranking and its own error
 * rethrown unchanged, exactly as before.
 */
export async function withFailover<T>(
  urls: string[],
  attempt: (url: string) => Promise<T>,
  opts: { key?: string | number; isOpen?: (url: string) => boolean; health?: PoolHealth[] } = {}
): Promise<T> {
  const ranked = urls.length <= 1 ? urls : rankEndpoints(urls, opts.health, opts.isOpen);
  if (ranked.length === 0) throw new Error('RPC: all endpoints failed (none available)');
  let last: unknown;
  for (const url of ranked) {
    try {
      const res = await attempt(url);
      if (opts.key !== undefined) recordActiveEndpoint(opts.key, url);
      return res;
    } catch (err) {
      last = err;
    }
  }
  if (urls.length <= 1) throw last;
  throw new Error(
    `RPC: all endpoints failed (${ranked.length} tried): ${last instanceof Error ? last.message : String(last)}`
  );
}
