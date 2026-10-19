/**
 * Issue #725: SSL certificate & domain expiry monitors.
 *
 * Monitors live in skynet.expiry_monitors (migration 139), seeded with the
 * official XDC endpoints. The ExpiryMonitor background job (wired in
 * services/background-jobs.ts) runs checkExpiryMonitors() every few hours:
 *
 *   - kind='tls'    → TLS handshake probe reads the peer certificate's
 *                     notAfter (plus issuer/subject for the dashboard).
 *   - kind='domain' → RDAP lookup reads the registration "expiration" event.
 *
 * When days-left crosses the 30/14/7-day thresholds an alert is inserted into
 * skynet.alerts (fingerprint-deduped, one alert per threshold bucket per
 * expiry date); when the endpoint is renewed past 30 days the open alerts are
 * resolved automatically. The dashboard panel on /security reads the same
 * table via GET /api/v1/security/expiry.
 *
 * Degradation contract (same as lib/contract-watches.ts): a failing endpoint,
 * RDAP server or DB write must never crash the job — the monitor row is
 * marked errored (last_error + consecutive_failures) and retried next cycle.
 */

import tls from 'node:tls';
import type { QueryResult, QueryResultRow } from 'pg';
import { query } from '@/lib/db';
import { logger } from '@/lib/logger';

// ─────────────────────────────────────────────────────────────
// Types + tuning
// ─────────────────────────────────────────────────────────────

export type MonitorKind = 'tls' | 'domain';

export interface ExpiryMonitorRow {
  id: number;
  kind: MonitorKind;
  target: string;
  port: number;
  label: string;
  chain_id: number | null;
  is_active: boolean;
  expires_at: string | null;
  issuer: string | null;
  subject: string | null;
  last_checked_at: string | null;
  last_error: string | null;
  consecutive_failures: number;
  created_at: string;
  updated_at: string;
}

export const EXPIRY_MONITOR_COLUMNS =
  'id, kind, target, port, label, chain_id, is_active, expires_at, issuer, subject, ' +
  'last_checked_at, last_error, consecutive_failures, created_at, updated_at';

/** Days-left thresholds that raise alerts (#725: 30/14/7 days). */
export const EXPIRY_ALERT_THRESHOLDS_DAYS = [30, 14, 7] as const;

export const TLS_PROBE_TIMEOUT_MS = 10_000;
export const RDAP_TIMEOUT_MS = 15_000;

const DAY_MS = 86_400_000;

type QueryFn = <T extends QueryResultRow = any>(
  text: string,
  params?: any[]
) => Promise<QueryResult<T>>;

// ─────────────────────────────────────────────────────────────
// Pure helpers (exported for tests)
// ─────────────────────────────────────────────────────────────

/** Whole days until expiry; negative when already expired. */
export function daysUntilExpiry(expiresAt: Date | string, now: Date | string): number {
  return Math.floor((new Date(expiresAt).getTime() - new Date(now).getTime()) / DAY_MS);
}

/**
 * Alert severity for a given number of days left, or null when the expiry is
 * outside every threshold (healthy). Already-expired (daysLeft < 0) is
 * critical. Severity mapping follows the #725 thresholds: ≤7d critical,
 * ≤14d warning, ≤30d info.
 */
export function severityForDaysLeft(daysLeft: number): 'critical' | 'warning' | 'info' | null {
  if (daysLeft <= 7) return 'critical';
  if (daysLeft <= 14) return 'warning';
  if (daysLeft <= 30) return 'info';
  return null;
}

/** Alert rule_type stored on skynet.alerts rows for this monitor kind. */
export function alertRuleType(kind: MonitorKind): 'cert_expiry' | 'domain_expiry' {
  return kind === 'tls' ? 'cert_expiry' : 'domain_expiry';
}

/**
 * Extract the registration expiry from an RDAP domain response: the first
 * event whose eventAction is "expiration" (RFC 9083). Returns an ISO string,
 * or null when the response carries no parseable expiration event.
 */
export function parseRdapExpiry(rdap: unknown): string | null {
  if (!rdap || typeof rdap !== 'object') return null;
  const events = (rdap as { events?: unknown }).events;
  if (!Array.isArray(events)) return null;
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    const { eventAction, eventDate } = ev as { eventAction?: unknown; eventDate?: unknown };
    if (typeof eventAction !== 'string' || typeof eventDate !== 'string') continue;
    if (eventAction.toLowerCase() !== 'expiration') continue;
    const ts = Date.parse(eventDate);
    if (!Number.isNaN(ts)) return new Date(ts).toISOString();
  }
  return null;
}

// ─────────────────────────────────────────────────────────────
// Probes
// ─────────────────────────────────────────────────────────────

export interface TlsCertInfo {
  /** Certificate notAfter as ISO string. */
  notAfter: string;
  issuer: string | null;
  subject: string | null;
}

/**
 * Read the peer certificate of host:port via a TLS handshake. SNI is set and
 * certificate validation is intentionally disabled — an endpoint serving an
 * invalid/expired chain must still yield its notAfter (that is exactly the
 * condition this monitor exists to report).
 */
export function probeTlsCertificate(
  host: string,
  port = 443,
  timeoutMs = TLS_PROBE_TIMEOUT_MS
): Promise<TlsCertInfo> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = tls.connect({
      host,
      port,
      servername: host,
      rejectUnauthorized: false,
    });

    const done = (err: Error | null, info?: TlsCertInfo) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) reject(err);
      else resolve(info!);
    };

    socket.setTimeout(timeoutMs);
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate();
      if (!cert || !cert.valid_to) {
        done(new Error(`no peer certificate presented by ${host}:${port}`));
        return;
      }
      const notAfter = Date.parse(cert.valid_to);
      if (Number.isNaN(notAfter)) {
        done(new Error(`unparseable certificate notAfter: ${cert.valid_to}`));
        return;
      }
      // Node types cert name fields as string | string[] (multi-valued RDNs).
      const field = (v: string | string[] | undefined): string | null =>
        Array.isArray(v) ? (v[0] ?? null) : (v ?? null);
      done(null, {
        notAfter: new Date(notAfter).toISOString(),
        issuer: field(cert.issuer?.O) ?? field(cert.issuer?.CN),
        subject: field(cert.subject?.CN),
      });
    });
    socket.once('timeout', () =>
      done(new Error(`TLS probe to ${host}:${port} timed out after ${timeoutMs}ms`))
    );
    socket.once('error', (err) => done(err));
  });
}

/**
 * Look up the registration expiry of a domain via RDAP (rdap.org bootstrap
 * redirects to the authoritative registry server; fetch follows redirects).
 * Returns the expiry as an ISO string; throws on transport/HTTP errors and
 * when the response carries no expiration event.
 */
export async function lookupDomainExpiry(
  domain: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = RDAP_TIMEOUT_MS
): Promise<string> {
  const res = await fetchImpl(`https://rdap.org/domain/${encodeURIComponent(domain)}`, {
    headers: { Accept: 'application/rdap+json, application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 404) throw new Error(`domain ${domain} not found (RDAP 404)`);
  if (!res.ok) throw new Error(`RDAP lookup for ${domain} failed with HTTP ${res.status}`);
  const expiry = parseRdapExpiry(await res.json());
  if (!expiry) throw new Error(`RDAP response for ${domain} has no expiration event`);
  return expiry;
}

// ─────────────────────────────────────────────────────────────
// Alerting
// ─────────────────────────────────────────────────────────────

/**
 * Fire one alert for a threshold bucket. Deduped by fingerprint — the expiry
 * date is part of the fingerprint so a renewed certificate (new expiry date)
 * alerts again, while repeated checks of the same certificate do not.
 * Returns true when a new alert row was inserted.
 */
async function fireExpiryAlert(
  queryFn: QueryFn,
  monitor: ExpiryMonitorRow,
  daysLeft: number,
  severity: 'critical' | 'warning' | 'info',
  expiresAt: string
): Promise<boolean> {
  const ruleType = alertRuleType(monitor.kind);
  const expiryDay = expiresAt.slice(0, 10);
  const fingerprint = `${ruleType}-${monitor.target}-${monitor.port}-${severity}-${expiryDay}`;
  const what = monitor.kind === 'tls' ? 'TLS certificate' : 'Domain registration';
  const where = monitor.kind === 'tls' ? `${monitor.target}:${monitor.port}` : monitor.target;
  const when = daysLeft < 0 ? `expired ${-daysLeft} day(s) ago` : `expires in ${daysLeft} day(s)`;

  // Dedup: one active alert per (monitor, bucket, expiry date) at a time.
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
      monitor.target,
      ruleType,
      severity,
      `${what} expiring soon: ${where}`,
      `${what} for ${monitor.label || where} (${where}) ${when} on ${expiryDay}. ` +
        `Threshold ${severity} reached — renew before ${expiryDay}.`,
      fingerprint,
    ]
  );
  return ins.rows.length > 0;
}

/**
 * Resolve every open expiry alert for this monitor (called when the endpoint
 * was renewed past all thresholds). Returns the number of alerts resolved.
 */
async function resolveExpiryAlerts(
  queryFn: QueryFn,
  monitor: ExpiryMonitorRow
): Promise<number> {
  const res = await queryFn(
    `UPDATE skynet.alerts
        SET status = 'resolved', resolved_at = NOW()
      WHERE rule_type = $1 AND node_name = $2 AND status = 'active'`,
    [alertRuleType(monitor.kind), monitor.target]
  );
  return res.rowCount ?? 0;
}

// ─────────────────────────────────────────────────────────────
// Main check cycle
// ─────────────────────────────────────────────────────────────

export interface ExpiryCheckDeps {
  queryFn?: QueryFn;
  tlsProbe?: typeof probeTlsCertificate;
  domainLookup?: typeof lookupDomainExpiry;
  now?: Date;
}

export interface ExpiryCheckSummary {
  /** Active monitors loaded from the table. */
  monitors: number;
  /** Monitors probed successfully this run. */
  checked: number;
  alertsFired: number;
  alertsResolved: number;
  /** Monitors whose probe failed this run. */
  errored: number;
  /** True when skynet.expiry_monitors is missing (migration 139 not applied). */
  tableMissing: boolean;
}

/**
 * Run one check cycle over all active monitors. Per-monitor failures are
 * recorded on the row and never rethrown; only a missing table short-circuits
 * the whole cycle.
 */
export async function checkExpiryMonitors(deps: ExpiryCheckDeps = {}): Promise<ExpiryCheckSummary> {
  const queryFn = deps.queryFn ?? query;
  const tlsProbe = deps.tlsProbe ?? probeTlsCertificate;
  const domainLookup = deps.domainLookup ?? lookupDomainExpiry;
  const now = deps.now ?? new Date();

  const summary: ExpiryCheckSummary = {
    monitors: 0,
    checked: 0,
    alertsFired: 0,
    alertsResolved: 0,
    errored: 0,
    tableMissing: false,
  };

  let rows: ExpiryMonitorRow[];
  try {
    const res = await queryFn<ExpiryMonitorRow>(
      `SELECT ${EXPIRY_MONITOR_COLUMNS}
         FROM skynet.expiry_monitors
        WHERE is_active = true
        ORDER BY kind, id`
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
    try {
      let expiresAt: string;
      let issuer: string | null = null;
      let subject: string | null = null;

      if (monitor.kind === 'tls') {
        const info = await tlsProbe(monitor.target, monitor.port ?? 443);
        expiresAt = info.notAfter;
        issuer = info.issuer;
        subject = info.subject;
      } else {
        expiresAt = await domainLookup(monitor.target);
      }

      await queryFn(
        `UPDATE skynet.expiry_monitors
            SET expires_at = $2,
                issuer = $3,
                subject = $4,
                last_checked_at = NOW(),
                last_error = NULL,
                consecutive_failures = 0,
                updated_at = NOW()
          WHERE id = $1`,
        [monitor.id, expiresAt, issuer, subject]
      );
      summary.checked++;

      const daysLeft = daysUntilExpiry(expiresAt, now);
      const severity = severityForDaysLeft(daysLeft);
      if (severity) {
        if (await fireExpiryAlert(queryFn, monitor, daysLeft, severity, expiresAt)) {
          summary.alertsFired++;
        }
      } else {
        // Renewed / healthy again — close any open threshold alerts.
        summary.alertsResolved += await resolveExpiryAlerts(queryFn, monitor);
      }
    } catch (err: any) {
      summary.errored++;
      const message = String(err?.message ?? err).slice(0, 500);
      logger.warn('[ExpiryMonitor] check failed', {
        kind: monitor.kind,
        target: monitor.target,
        error: message,
      });
      await queryFn(
        `UPDATE skynet.expiry_monitors
            SET last_error = $2,
                consecutive_failures = consecutive_failures + 1,
                last_checked_at = NOW(),
                updated_at = NOW()
          WHERE id = $1`,
        [monitor.id, message]
      ).catch(() => {}); // monitoring must never take the job down
    }
  }

  return summary;
}
