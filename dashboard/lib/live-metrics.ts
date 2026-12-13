/**
 * Per-chain Grafana links, discovered — not configured.
 * A network has live metrics when `${base}/<chainId>` answers 2xx/3xx on the
 * Grafana host (live.xone.sh). New network = publish its dashboard there; SkyNet
 * picks it up within TTL_MS, no registry change.
 */
export const LIVE_METRICS_BASE = process.env.LIVE_METRICS_BASE || 'https://live.xone.sh';
const TTL_MS = 10 * 60_000;
const cache = new Map<number, { at: number; url: Promise<string | null> }>();

export async function probeLiveMetrics(chainId: number, fetchImpl: typeof fetch = fetch, base = LIVE_METRICS_BASE): Promise<string | null> {
  const url = `${base}/${chainId}`;
  try {
    const res = await fetchImpl(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(5000) });
    return res.status >= 200 && res.status < 400 ? url : null;
  } catch {
    return null;
  }
}

export function getLiveMetricsUrl(chainId: number): Promise<string | null> {
  const hit = cache.get(chainId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.url;
  const url = probeLiveMetrics(chainId);
  cache.set(chainId, { at: Date.now(), url });
  return url;
}
