/**
 * Geo-enrichment for skynet.nodes — resolves node IPs to lat/lng/city/country
 * so the dashboard map can plot ethstats-fed nodes, plus ASN / hosting
 * provider (issue #644) for the per-ASN / per-provider concentration
 * analytics served by /api/v1/network/concentration.
 *
 * Geolocation source: ip-api.com batch endpoint (same pattern as
 * app/api/security/nodes/route.ts `geolocateBatch`), extended with lat/lon.
 * Free tier limits: ≤45 req/min single, batch up to 100 IPs per request —
 * so we send sequential batches with a configurable delay between them.
 *
 * Never throws: every stage catches and logs, the cycle always completes.
 */

import type { Pool } from 'pg';
import { normalizeHostingProvider, parseAsnString } from './hosting-providers';

// =============================================================================
// Types
// =============================================================================

export interface GeoResult {
  countryCode: string;
  city: string;
  lat: number;
  lng: number;
  /** Numeric ASN (e.g. 16509), null when ip-api returned none. */
  asn: number | null;
  /** ASN organization name (ip-api `asname`, else the `as` suffix). */
  asnName: string | null;
  /** Canonical hosting/cloud provider, null for non-hosting networks. */
  hostingProvider: string | null;
}

export interface GeoEnrichOptions {
  /** Max IPs per ip-api batch request (ip-api max: 100). */
  batchSize?: number;
  /** Delay between batch requests (rate limiting). Default 4500ms (~13 req/min). */
  batchDelayMs?: number;
  /** Per-request timeout. */
  fetchTimeoutMs?: number;
  /** Max candidate nodes processed per cycle. */
  maxNodesPerCycle?: number;
  /** Only enrich nodes seen within this window (minutes). Default 1440 (24h). */
  seenWithinMinutes?: number;
  /** Shared in-memory IP → geo cache (persists across cycles). */
  cache?: Map<string, GeoResult | null>;
  /** Injectable logger; defaults to JSON-lines on stdout. */
  log?: (level: 'debug' | 'info' | 'warn' | 'error' | 'fatal', message: string, context?: Record<string, unknown>) => void;
}

export interface GeoEnrichSummary {
  candidates: number;
  skippedPrivate: number;
  cacheHits: number;
  queried: number;
  resolved: number;
  updated: number;
  durationMs: number;
}

type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'fatal';

type JsonLog = (level: LogLevel, message: string, context?: Record<string, unknown>) => void;

const defaultLog: JsonLog = (level, message, context) => {
  process.stdout.write(JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    service: 'skynet-geo-enrich',
    message,
    ...context,
  }) + '\n');
};

// =============================================================================
// Private / reserved IP detection
// =============================================================================

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return true; // malformed — treat as not geolocatable
  const octets = parts.map((p) => Number(p));
  if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return true;
  const [a, b] = octets as [number, number, number, number];
  if (a === 10) return true;                          // 10.0.0.0/8
  if (a === 127) return true;                         // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true;            // 169.254.0.0/16 link-local
  if (a === 172 && b >= 16 && b <= 31) return true;   // 172.16.0.0/12
  if (a === 192 && b === 168) return true;            // 192.168.0.0/16
  if (a === 0) return true;                           // 0.0.0.0/8
  if (a >= 224) return true;                          // multicast + reserved
  return false;
}

function isPrivateIpv6(ip: string): boolean {
  const norm = ip.toLowerCase();
  if (norm === '::1' || norm === '::') return true;   // loopback / unspecified
  // First hextet after expanding the common short forms is enough for
  // fc00::/7 (fcxx–fdxx) and fe80::/10 (fe80–febf).
  const first = norm.split(':')[0] || '0';
  const firstHextet = parseInt(first, 16);
  if (Number.isNaN(firstHextet)) return true;
  if ((firstHextet & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((firstHextet & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  return false;
}

/**
 * Returns true for private, loopback, link-local, reserved or malformed IPs
 * that ip-api cannot meaningfully geolocate. Exported for unit tests.
 */
export function isPrivateIp(ip: string): boolean {
  if (!ip || typeof ip !== 'string') return true;
  const trimmed = ip.trim();
  if (!trimmed) return true;
  // Strip IPv4-mapped IPv6 prefix, e.g. ::ffff:1.2.3.4
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(trimmed);
  if (mapped) return isPrivateIpv4(mapped[1]!);
  if (trimmed.includes(':')) return isPrivateIpv6(trimmed);
  return isPrivateIpv4(trimmed);
}

// =============================================================================
// ip-api.com batch geolocation
// =============================================================================

const IP_API_BATCH_URL =
  'http://ip-api.com/batch?fields=status,message,query,countryCode,city,lat,lon,as,asname,isp,org';

interface IpApiBatchItem {
  status: string;
  message?: string;
  query: string;
  countryCode?: string;
  city?: string;
  lat?: number;
  lon?: number;
  /** e.g. "AS16509 Amazon.com, Inc." */
  as?: string;
  asname?: string;
  isp?: string;
  org?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Geolocate a chunk of IPs via the ip-api.com batch endpoint.
 * Mirrors the fetch pattern in app/api/security/nodes/route.ts.
 * On 429, honors X-Ttl/Retry-After and retries the chunk once.
 */
async function geolocateBatch(
  ips: string[],
  timeoutMs: number,
  log: JsonLog,
): Promise<Map<string, GeoResult | null>> {
  const result = new Map<string, GeoResult | null>();

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(IP_API_BATCH_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(ips.map((ip) => ({ query: ip }))),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.status === 429) {
        const retryAfterSec =
          parseInt(res.headers.get('x-ttl') || '', 10) ||
          parseInt(res.headers.get('retry-after') || '', 10) ||
          60;
        log('warn', 'geo_rate_limited', { retryAfterSec, attempt });
        if (attempt === 0) {
          await sleep(retryAfterSec * 1000);
          continue;
        }
        // Giving up on this chunk — back off so subsequent chunks (and the
        // next cycle) don't keep hammering a rate-limited API.
        await sleep(60_000);
        break;
      }

      if (!res.ok) {
        log('warn', 'geo_http_error', { status: res.status });
        // Back off before the caller moves on to the next chunk.
        await sleep(60_000);
        break;
      }

      const data = (await res.json()) as IpApiBatchItem[];
      for (const item of data) {
        if (
          item.status === 'success' &&
          typeof item.lat === 'number' &&
          typeof item.lon === 'number'
        ) {
          const parsedAsn = parseAsnString(item.as ?? null);
          const asnName =
            ((item.asname || parsedAsn.name || '').trim() || null)?.slice(0, 255) ?? null;
          const hostingProvider = normalizeHostingProvider({
            asn: parsedAsn.asn,
            asnName,
            org: item.org,
            isp: item.isp,
          });
          result.set(item.query, {
            countryCode: (item.countryCode || '').slice(0, 5),
            city: (item.city || '').slice(0, 100),
            lat: item.lat,
            lng: item.lon,
            asn: parsedAsn.asn,
            asnName,
            hostingProvider: hostingProvider ? hostingProvider.slice(0, 100) : null,
          });
        } else {
          result.set(item.query, null);
        }
      }
      return result;
    } catch (err) {
      log('warn', 'geo_batch_error', {
        error: err instanceof Error ? err.message : String(err),
        batchSize: ips.length,
      });
      break;
    }
  }
  return result;
}

// =============================================================================
// Main cycle
// =============================================================================

/**
 * Run one enrichment cycle: pick active, recently-seen nodes with an IP but
 * no location (or, once migration 157 lands, no ASN), geolocate them, and
 * update skynet.nodes.location_* plus asn/asn_name/hosting_provider.
 *
 * Resolves column presence at runtime (`node_ip` lands with migration 024,
 * `asn` with migration 157), so the worker degrades gracefully before/without
 * those migrations.
 */
export async function runGeoEnrichCycle(
  pool: Pool,
  opts: GeoEnrichOptions = {},
): Promise<GeoEnrichSummary> {
  const startedAt = Date.now();
  const log = opts.log ?? defaultLog;
  const batchSize = Math.min(opts.batchSize ?? 100, 100);
  const batchDelayMs = opts.batchDelayMs ?? 4_500;
  const fetchTimeoutMs = opts.fetchTimeoutMs ?? 8_000;
  const maxNodes = opts.maxNodesPerCycle ?? 1_000;
  const seenWithinMinutes = opts.seenWithinMinutes ?? 1_440;
  const cache = opts.cache ?? new Map<string, GeoResult | null>();

  const summary: GeoEnrichSummary = {
    candidates: 0,
    skippedPrivate: 0,
    cacheHits: 0,
    queried: 0,
    resolved: 0,
    updated: 0,
    durationMs: 0,
  };

  try {
    // ── 0. Bail out cleanly if node_ip doesn't exist yet (pre-migration-024).
    // The ASN columns land with migration 157; until then the worker keeps
    // doing geo-only enrichment and simply skips ASN persistence. ────────────
    const colRes = await pool.query<{ column_name: string }>(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_schema = 'skynet' AND table_name = 'nodes'
          AND column_name IN ('node_ip', 'asn')`,
    );
    const columns = new Set(colRes.rows.map((r) => r.column_name));
    if (!columns.has('node_ip')) {
      log('info', 'geo_enrich_skipped', { reason: 'node_ip column not present yet' });
      summary.durationMs = Date.now() - startedAt;
      return summary;
    }
    const hasAsnColumns = columns.has('asn');

    // ── 1. Candidates: has IP, missing geo (or ASN), active and recently seen ─
    // node_ip is the ethstats-path IP; heartbeat-path nodes only have the
    // postgres `ipv4` inet column, so fall back to it when node_ip is empty.
    const rows = await pool.query<{ id: string; node_ip: string }>(
      `SELECT id, COALESCE(NULLIF(node_ip, ''), host(ipv4)) AS node_ip
         FROM skynet.nodes
        WHERE COALESCE(NULLIF(node_ip, ''), host(ipv4)) IS NOT NULL
          AND ${hasAsnColumns ? '(location_lat IS NULL OR asn IS NULL)' : 'location_lat IS NULL'}
          AND is_active = true
          AND last_seen > NOW() - ($1 || ' minutes')::interval
        ORDER BY last_seen DESC
        LIMIT $2`,
      [String(seenWithinMinutes), maxNodes],
    );
    summary.candidates = rows.rows.length;

    // ── 2. Filter private IPs, dedupe, apply cache ────────────────────────────
    const ipToNodeIds = new Map<string, string[]>();
    const resolvedNow = new Map<string, GeoResult | null>();

    for (const row of rows.rows) {
      const ip = row.node_ip.trim();
      if (isPrivateIp(ip)) {
        summary.skippedPrivate++;
        continue;
      }
      if (cache.has(ip)) {
        summary.cacheHits++;
        const cached = cache.get(ip);
        if (cached) resolvedNow.set(ip, cached);
        continue;
      }
      const ids = ipToNodeIds.get(ip);
      if (ids) ids.push(row.id);
      else ipToNodeIds.set(ip, [row.id]);
    }

    // ── 3. Geolocate unknown IPs in rate-limited batches ─────────────────────
    const toQuery = [...ipToNodeIds.keys()];
    for (let i = 0; i < toQuery.length; i += batchSize) {
      const chunk = toQuery.slice(i, i + batchSize);
      const geo = await geolocateBatch(chunk, fetchTimeoutMs, log);
      summary.queried += chunk.length;
      for (const ip of chunk) {
        // Only cache IPs that got a definitive response from ip-api.
        // On 429/non-OK/fetch errors the response array is absent, so those
        // IPs stay uncached and are retried on the next cycle.
        if (!geo.has(ip)) continue;
        const r = geo.get(ip) ?? null;
        cache.set(ip, r);
        if (r) {
          resolvedNow.set(ip, r);
          summary.resolved++;
        }
      }
      if (i + batchSize < toQuery.length) await sleep(batchDelayMs);
    }

    // ── 4. Persist ────────────────────────────────────────────────────────────
    for (const [ip, geo] of resolvedNow) {
      if (!geo) continue;
      try {
        const upd = hasAsnColumns
          ? await pool.query(
              `UPDATE skynet.nodes
                  SET location_lat     = $1,
                      location_lng     = $2,
                      location_country = $3,
                      location_city    = $4,
                      asn              = $5,
                      asn_name         = $6,
                      hosting_provider = $7,
                      updated_at       = NOW()
                WHERE COALESCE(NULLIF(node_ip, ''), host(ipv4)) = $8
                  AND (location_lat IS NULL OR asn IS NULL)`,
              [
                geo.lat,
                geo.lng,
                geo.countryCode || null,
                geo.city || null,
                geo.asn,
                geo.asnName,
                geo.hostingProvider,
                ip,
              ],
            )
          : await pool.query(
              `UPDATE skynet.nodes
                  SET location_lat     = $1,
                      location_lng     = $2,
                      location_country = $3,
                      location_city    = $4,
                      updated_at       = NOW()
                WHERE COALESCE(NULLIF(node_ip, ''), host(ipv4)) = $5
                  AND location_lat IS NULL`,
              [geo.lat, geo.lng, geo.countryCode || null, geo.city || null, ip],
            );
        summary.updated += upd.rowCount ?? 0;
      } catch (err) {
        log('error', 'geo_update_error', {
          ip,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } catch (err) {
    // Cycle must never throw — the caller's interval keeps running.
    log('error', 'geo_enrich_cycle_error', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  summary.durationMs = Date.now() - startedAt;
  log('info', 'geo_enrich_cycle_done', { ...summary });
  return summary;
}
