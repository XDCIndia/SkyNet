/**
 * Issue #761: Ecosystem frontend integrity monitoring (DNS/SSL/content-hash).
 *
 * Watches the core XDC ecosystem properties (websites, explorers, docs) for
 * silent tampering — DNS hijacks, unexpected TLS certificate swaps and page
 * content changes. Monitors live in skynet.frontend_integrity_monitors
 * (migration 166), seeded with 6 official properties. The
 * FrontendIntegrityMonitor background job (wired in
 * services/background-jobs.ts) runs checkFrontendIntegrityMonitors() every
 * few minutes and probes each monitor whose own interval_seconds has elapsed:
 *
 *   check_dns     → A/AAAA/NS records for the URL hostname
 *   check_tls     → SHA-256 fingerprint of the presented TLS certificate
 *   check_content → SHA-256 hash of the fetched page body
 *
 * The first successful probe of an aspect establishes its baseline — no alert.
 * A later probe that diverges from the baseline fires a deduped alert into
 * skynet.alerts (DNS/TLS drift = critical, content drift = warning) and stamps
 * last_changed_at; when the observed value returns to the baseline the open
 * drift alert is resolved automatically. An operator acknowledges a
 * legitimate change by resetting the baseline via
 * PATCH /api/v1/security/frontend-integrity. The dashboard panel on /security
 * reads the same table via GET /api/v1/security/frontend-integrity.
 *
 * Degradation contract (same as lib/expiry-monitor.ts): a failing endpoint,
 * DNS resolver or DB write must never crash the job — the monitor row is
 * marked errored (last_error + consecutive_failures) and retried next cycle.
 */

import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import tls from 'node:tls';
import type { QueryResult, QueryResultRow } from 'pg';
import { query } from '@/lib/db';
import { logger } from '@/lib/logger';

// ─────────────────────────────────────────────────────────────
// Types + tuning
// ─────────────────────────────────────────────────────────────

/** Baseline DNS record sets stored on the monitor row (JSONB). */
export interface DnsRecords {
  A: string[];
  AAAA: string[];
  NS: string[];
}

export type IntegrityAspect = 'dns' | 'tls' | 'content';

export interface FrontendMonitorRow {
  id: number;
  name: string;
  url: string;
  check_dns: boolean;
  check_tls: boolean;
  check_content: boolean;
  interval_seconds: number;
  is_active: boolean;
  dns_records: DnsRecords | null;
  tls_fingerprint: string | null;
  content_hash: string | null;
  last_checked_at: string | null;
  last_changed_at: string | null;
  last_error: string | null;
  consecutive_failures: number;
  created_at: string;
  updated_at: string;
}

export const FRONTEND_MONITOR_COLUMNS =
  'id, name, url, check_dns, check_tls, check_content, interval_seconds, is_active, ' +
  'dns_records, tls_fingerprint, content_hash, last_checked_at, last_changed_at, ' +
  'last_error, consecutive_failures, created_at, updated_at';

/** Per-monitor check cadence bounds (#761: configurable intervals). */
export const MIN_INTERVAL_SECONDS = 300; // 5 min
export const MAX_INTERVAL_SECONDS = 86_400; // 24 h
export const DEFAULT_INTERVAL_SECONDS = 3600; // 1 h

export const DNS_PROBE_TIMEOUT_MS = 10_000;
export const TLS_PROBE_TIMEOUT_MS = 10_000;
export const CONTENT_FETCH_TIMEOUT_MS = 15_000;
/** Cap on page bodies read for hashing — 4 MiB is plenty for a landing page. */
export const CONTENT_MAX_BYTES = 4 * 1024 * 1024;

type QueryFn = <T extends QueryResultRow = any>(
  text: string,
  params?: any[]
) => Promise<QueryResult<T>>;

// ─────────────────────────────────────────────────────────────
// Pure helpers (exported for tests)
// ─────────────────────────────────────────────────────────────

/** Hostname probed for a monitor URL, lowercased; null when unparseable. */
export function hostnameFromUrl(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

/** Lowercase + sort record sets so comparison is order-insensitive. */
export function canonicalizeDnsRecords(records: DnsRecords): DnsRecords {
  const canon = (values: string[]) =>
    [...new Set(values.map((v) => v.toLowerCase()))].sort();
  return { A: canon(records.A), AAAA: canon(records.AAAA), NS: canon(records.NS) };
}

export function dnsRecordsEqual(a: DnsRecords, b: DnsRecords): boolean {
  const ca = canonicalizeDnsRecords(a);
  const cb = canonicalizeDnsRecords(b);
  return (
    ca.A.join(',') === cb.A.join(',') &&
    ca.AAAA.join(',') === cb.AAAA.join(',') &&
    ca.NS.join(',') === cb.NS.join(',')
  );
}

/** SHA-256 hex of a page body — the content integrity hash. */
export function contentHash(body: string): string {
  return crypto.createHash('sha256').update(body).digest('hex');
}

/** Normalize a Node certificate fingerprint ("AB:CD:…") to lowercase hex. */
export function normalizeFingerprint(fingerprint: string): string {
  return fingerprint.replace(/:/g, '').toLowerCase();
}

/** Alert rule_type stored on skynet.alerts rows per drifted aspect. */
export function alertRuleType(
  aspect: IntegrityAspect
): 'frontend_dns_change' | 'frontend_tls_change' | 'frontend_content_change' {
  switch (aspect) {
    case 'dns':
      return 'frontend_dns_change';
    case 'tls':
      return 'frontend_tls_change';
    case 'content':
      return 'frontend_content_change';
  }
}

/** DNS hijacks and cert swaps are critical; content drift is a warning. */
export function severityForAspect(aspect: IntegrityAspect): 'critical' | 'warning' {
  return aspect === 'content' ? 'warning' : 'critical';
}

/** True when the monitor's own interval has elapsed since the last check. */
export function isMonitorDue(
  monitor: Pick<FrontendMonitorRow, 'last_checked_at' | 'interval_seconds'>,
  now: Date
): boolean {
  if (!monitor.last_checked_at) return true;
  const elapsedMs = now.getTime() - new Date(monitor.last_checked_at).getTime();
  return elapsedMs >= monitor.interval_seconds * 1000;
}

// ─────────────────────────────────────────────────────────────
// Probes
// ─────────────────────────────────────────────────────────────

/** A record type with no data is fine; transport failures are not. */
function isNoDataError(err: any): boolean {
  return err?.code === 'ENODATA' || err?.code === 'ENOTFOUND';
}

/**
 * Resolve the A/AAAA/NS record sets for a hostname. Individual record types
 * with no data come back as empty lists; a resolver/transport failure rejects
 * (the monitor row is marked errored and retried next cycle).
 */
export async function probeDnsRecords(hostname: string): Promise<DnsRecords> {
  const settle = async (p: Promise<string[]>): Promise<string[]> => {
    try {
      return await p;
    } catch (err: any) {
      if (isNoDataError(err)) return [];
      throw err;
    }
  };
  const [a, aaaa, ns] = await Promise.all([
    settle(dns.resolve4(hostname)),
    settle(dns.resolve6(hostname)),
    settle(dns.resolveNs(hostname)),
  ]);
  return canonicalizeDnsRecords({ A: a, AAAA: aaaa, NS: ns });
}

/**
 * Read the SHA-256 fingerprint of the peer certificate of host:port via a
 * TLS handshake. Certificate validation is intentionally disabled — an
 * endpoint serving an invalid/self-signed chain must still yield its
 * fingerprint (that is exactly the condition this monitor exists to report).
 */
export function probeTlsFingerprint(
  host: string,
  port = 443,
  timeoutMs = TLS_PROBE_TIMEOUT_MS
): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = tls.connect({
      host,
      port,
      servername: host,
      rejectUnauthorized: false,
    });

    const done = (err: Error | null, fingerprint?: string) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) reject(err);
      else resolve(fingerprint!);
    };

    socket.setTimeout(timeoutMs);
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate();
      if (!cert || !cert.fingerprint256) {
        done(new Error(`no peer certificate presented by ${host}:${port}`));
        return;
      }
      done(null, normalizeFingerprint(cert.fingerprint256));
    });
    socket.once('timeout', () =>
      done(new Error(`TLS probe to ${host}:${port} timed out after ${timeoutMs}ms`))
    );
    socket.once('error', (err) => done(err));
  });
}

/**
 * Fetch a page and return the SHA-256 hash of its body. Throws on transport
 * errors and non-2xx responses. Bodies are capped at CONTENT_MAX_BYTES.
 */
export async function probeContentHash(
  url: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = CONTENT_FETCH_TIMEOUT_MS
): Promise<string> {
  const res = await fetchImpl(url, {
    headers: { Accept: 'text/html,application/xhtml+xml', 'User-Agent': 'SkyNet-IntegrityMonitor/1.0' },
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`content fetch for ${url} failed with HTTP ${res.status}`);
  const body = (await res.text()).slice(0, CONTENT_MAX_BYTES);
  return contentHash(body);
}

// ─────────────────────────────────────────────────────────────
// Alerting
// ─────────────────────────────────────────────────────────────

/**
 * Fire one deduped drift alert for an aspect. The observed value is part of
 * the fingerprint, so repeated checks of the same drift do not duplicate,
 * while a *different* drift (or a re-drift after a return to baseline) alerts
 * again. Returns true when a new alert row was inserted.
 */
async function fireDriftAlert(
  queryFn: QueryFn,
  monitor: FrontendMonitorRow,
  aspect: IntegrityAspect,
  observed: string
): Promise<boolean> {
  const ruleType = alertRuleType(aspect);
  const severity = severityForAspect(aspect);
  const fingerprint = `${ruleType}-${monitor.id}-${observed.slice(0, 64)}`;
  const what =
    aspect === 'dns' ? 'DNS records' : aspect === 'tls' ? 'TLS certificate' : 'Page content';

  const existing = await queryFn(
    `SELECT id FROM skynet.alerts WHERE fingerprint = $1 AND status = 'active' LIMIT 1`,
    [fingerprint]
  );
  if (existing.rows.length > 0) return false;

  const ins = await queryFn(
    `INSERT INTO skynet.alerts
       (node_id, node_name, rule_type, severity, title, message, status, fingerprint, triggered_at)
     VALUES (NULL, $1, $2, $3, $4, $5, 'active', $6, NOW())
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [
      monitor.url,
      ruleType,
      severity,
      `Frontend integrity: ${what} changed for ${monitor.name}`,
      `${what} for ${monitor.name} (${monitor.url}) diverged from the recorded baseline ` +
        `(observed ${observed.slice(0, 80)}). This can indicate DNS hijacking, a ` +
        `certificate swap or unauthorized content modification. Verify the change; ` +
        `if legitimate, reset the baseline via PATCH /api/v1/security/frontend-integrity.`,
      fingerprint,
    ]
  );
  return ins.rows.length > 0;
}

/**
 * Resolve every open drift alert for one aspect of a monitor (called when the
 * observed value matches the baseline again). Returns the number resolved.
 */
async function resolveDriftAlerts(
  queryFn: QueryFn,
  monitor: FrontendMonitorRow,
  aspect: IntegrityAspect
): Promise<number> {
  const res = await queryFn(
    `UPDATE skynet.alerts
        SET status = 'resolved', resolved_at = NOW()
      WHERE rule_type = $1 AND node_name = $2 AND status = 'active'`,
    [alertRuleType(aspect), monitor.url]
  );
  return res.rowCount ?? 0;
}

// ─────────────────────────────────────────────────────────────
// Main check cycle
// ─────────────────────────────────────────────────────────────

export interface FrontendIntegrityDeps {
  queryFn?: QueryFn;
  dnsProbe?: typeof probeDnsRecords;
  tlsProbe?: typeof probeTlsFingerprint;
  contentProbe?: typeof probeContentHash;
  now?: Date;
}

export interface FrontendIntegritySummary {
  /** Active monitors loaded from the table. */
  monitors: number;
  /** Monitors whose own interval had elapsed and were probed this run. */
  due: number;
  /** Monitors probed with at least one aspect succeeding. */
  checked: number;
  /** Aspect baselines established on first successful probe (no alert). */
  baselinesSet: number;
  alertsFired: number;
  alertsResolved: number;
  /** Due monitors where every enabled aspect failed this run. */
  errored: number;
  /** True when skynet.frontend_integrity_monitors is missing (migration 166 not applied). */
  tableMissing: boolean;
}

interface AspectResult {
  aspect: IntegrityAspect;
  /** Observed value, serialized for comparison/storage. */
  observed: string;
  error?: undefined;
}

interface AspectFailure {
  aspect: IntegrityAspect;
  observed?: undefined;
  error: string;
}

/**
 * Run one check cycle over all active monitors whose own interval_seconds has
 * elapsed. Per-aspect probes are isolated: one failing aspect never blocks
 * the others, and only a monitor where every enabled aspect failed is marked
 * errored. A missing table short-circuits the whole cycle.
 */
export async function checkFrontendIntegrityMonitors(
  deps: FrontendIntegrityDeps = {}
): Promise<FrontendIntegritySummary> {
  const queryFn = deps.queryFn ?? query;
  const dnsProbe = deps.dnsProbe ?? probeDnsRecords;
  const tlsProbe = deps.tlsProbe ?? probeTlsFingerprint;
  const contentProbe = deps.contentProbe ?? probeContentHash;
  const now = deps.now ?? new Date();

  const summary: FrontendIntegritySummary = {
    monitors: 0,
    due: 0,
    checked: 0,
    baselinesSet: 0,
    alertsFired: 0,
    alertsResolved: 0,
    errored: 0,
    tableMissing: false,
  };

  let rows: FrontendMonitorRow[];
  try {
    const res = await queryFn<FrontendMonitorRow>(
      `SELECT ${FRONTEND_MONITOR_COLUMNS}
         FROM skynet.frontend_integrity_monitors
        WHERE is_active = true
        ORDER BY id`
    );
    rows = res.rows;
  } catch (err: any) {
    if (err?.message?.includes('does not exist')) {
      summary.tableMissing = true;
      return summary;
    }
    throw err;
  }
  summary.monitors = rows.length;

  for (const monitor of rows) {
    // Per-monitor cadence (#761: configurable intervals).
    if (!isMonitorDue(monitor, now)) continue;
    summary.due++;

    const host = hostnameFromUrl(monitor.url);
    if (!host) {
      summary.errored++;
      await queryFn(
        `UPDATE skynet.frontend_integrity_monitors
            SET last_error = $2,
                consecutive_failures = consecutive_failures + 1,
                last_checked_at = NOW(),
                updated_at = NOW()
          WHERE id = $1`,
        [monitor.id, `unparseable monitor URL: ${monitor.url}`]
      ).catch(() => {}); // monitoring must never take the job down
      continue;
    }

    // Probe every enabled aspect independently — one failing aspect must not
    // block the others.
    const probes: Array<Promise<AspectResult | AspectFailure>> = [];
    if (monitor.check_dns) {
      probes.push(
        dnsProbe(host)
          .then((records): AspectResult => ({ aspect: 'dns', observed: JSON.stringify(records) }))
          .catch((err): AspectFailure => ({ aspect: 'dns', error: String(err?.message ?? err) }))
      );
    }
    if (monitor.check_tls) {
      probes.push(
        tlsProbe(host, 443)
          .then((fp): AspectResult => ({ aspect: 'tls', observed: fp }))
          .catch((err): AspectFailure => ({ aspect: 'tls', error: String(err?.message ?? err) }))
      );
    }
    if (monitor.check_content) {
      probes.push(
        contentProbe(monitor.url)
          .then((hash): AspectResult => ({ aspect: 'content', observed: hash }))
          .catch((err): AspectFailure => ({ aspect: 'content', error: String(err?.message ?? err) }))
      );
    }
    const results = await Promise.all(probes);

    const succeeded = results.filter((r): r is AspectResult => !r.error);
    const failed = results.filter((r): r is AspectFailure => !!r.error);

    if (succeeded.length === 0) {
      // Every enabled aspect failed — mark the row errored, retry next cycle.
      summary.errored++;
      const message = failed
        .map((f) => `${f.aspect}: ${f.error}`)
        .join('; ')
        .slice(0, 500);
      logger.warn('[FrontendIntegrity] all probes failed', {
        monitor: monitor.url,
        error: message,
      });
      await queryFn(
        `UPDATE skynet.frontend_integrity_monitors
            SET last_error = $2,
                consecutive_failures = consecutive_failures + 1,
                last_checked_at = NOW(),
                updated_at = NOW()
          WHERE id = $1`,
        [monitor.id, message]
      ).catch(() => {}); // monitoring must never take the job down
      continue;
    }

    // Compare each successful probe against its baseline.
    let baselinesSet = 0;
    let drifted = false;
    const baselineUpdates: Record<string, string> = {};
    for (const result of succeeded) {
      const baseline =
        result.aspect === 'dns'
          ? monitor.dns_records
            ? JSON.stringify(canonicalizeDnsRecords(monitor.dns_records))
            : null
          : result.aspect === 'tls'
            ? monitor.tls_fingerprint
            : monitor.content_hash;

      if (baseline === null) {
        // First successful probe — establish the baseline, never alert.
        baselineUpdates[result.aspect] = result.observed;
        baselinesSet++;
      } else if (baseline !== result.observed) {
        drifted = true;
        logger.warn('[FrontendIntegrity] baseline drift detected', {
          monitor: monitor.url,
          aspect: result.aspect,
        });
        if (await fireDriftAlert(queryFn, monitor, result.aspect, result.observed)) {
          summary.alertsFired++;
        }
      } else {
        // Back to (or still at) baseline — close any open drift alert.
        summary.alertsResolved += await resolveDriftAlerts(queryFn, monitor, result.aspect);
      }
    }
    summary.baselinesSet += baselinesSet;
    summary.checked++;

    const errorNote = failed.length
      ? failed.map((f) => `${f.aspect}: ${f.error}`).join('; ').slice(0, 500)
      : null;

    await queryFn(
      `UPDATE skynet.frontend_integrity_monitors
          SET dns_records      = COALESCE($2, dns_records),
              tls_fingerprint  = COALESCE($3, tls_fingerprint),
              content_hash     = COALESCE($4, content_hash),
              last_checked_at  = NOW(),
              last_changed_at  = CASE WHEN $5 THEN NOW() ELSE last_changed_at END,
              last_error       = $6,
              consecutive_failures = CASE WHEN $6::text IS NULL THEN 0 ELSE consecutive_failures END,
              updated_at       = NOW()
        WHERE id = $1`,
      [
        monitor.id,
        baselineUpdates.dns ? JSON.parse(baselineUpdates.dns) : null,
        baselineUpdates.tls ?? null,
        baselineUpdates.content ?? null,
        drifted,
        errorNote,
      ]
    ).catch((err) => {
      logger.warn('[FrontendIntegrity] failed to persist monitor state', {
        monitor: monitor.url,
        error: String(err?.message ?? err),
      });
    });
  }

  return summary;
}
