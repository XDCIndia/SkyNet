/**
 * Snapshot Freshness Watchdog — Issue #728
 *
 * Polls the official XDC snapshot endpoints (mainnet + Apothem) with HTTP
 * HEAD requests and records freshness (Last-Modified age) and size
 * (Content-Length) in skynet.snapshot_watchdog (migration 138). Raises
 * deduped alerts when a snapshot goes stale (age past thresholds) or shrinks
 * (size regresses versus the previous observation), and resolves those
 * alerts on recovery. The /api/v1/snapshots endpoint and the dashboard
 * SnapshotFreshnessPanel render the stored state.
 *
 * Configuration (all optional, env-overridable):
 *   SNAPSHOT_MAINNET_URL            default https://download.xinfin.network/xdcchain.tar
 *   SNAPSHOT_APOTHEM_URL            default https://download.xinfin.network/apothem.tar
 *   SNAPSHOT_WATCHDOG_INTERVAL_MS   poll interval, default 1800000 (30 min)
 *   SNAPSHOT_STALE_WARN_SECONDS     default 129600 (36 h) — snapshots ship ~daily
 *   SNAPSHOT_STALE_CRITICAL_SECONDS default 259200 (72 h)
 *   SNAPSHOT_SHRINK_TOLERANCE_PERCENT default 1 — drops within this are ignored
 *
 * All database writes are fire-and-forget tolerant: the watchdog/alerts
 * tables may not exist yet on older databases, and monitoring must never
 * take the job down.
 */

import { query, queryAll } from '@/lib/db';
import { logger } from '@/lib/logger';
import { scheduleJob } from '@/lib/job-monitor';

export const DEFAULT_MAINNET_SNAPSHOT_URL = 'https://download.xinfin.network/xdcchain.tar';
export const DEFAULT_APOTHEM_SNAPSHOT_URL = 'https://download.xinfin.network/apothem.tar';

export const DEFAULT_POLL_INTERVAL_MS = 30 * 60_000;
export const DEFAULT_STALE_WARN_SECONDS = 36 * 3600;
export const DEFAULT_STALE_CRITICAL_SECONDS = 72 * 3600;
export const DEFAULT_SHRINK_TOLERANCE_PERCENT = 1;
export const PROBE_TIMEOUT_MS = 15_000;

export interface SnapshotEndpointConfig {
  name: string;
  url: string;
}

export type SnapshotStatus = 'ok' | 'stale' | 'very_stale' | 'unreachable' | 'unknown';

export interface SnapshotAssessment {
  status: SnapshotStatus;
  /** Age of the snapshot file in seconds, null when Last-Modified is missing. */
  ageSeconds: number | null;
  /** True when the size regressed beyond the shrink tolerance. */
  shrunk: boolean;
  /** Percentage size drop versus the previous observation (positive = shrink). */
  shrinkPercent: number | null;
}

// ─────────────────────────────────────────────────────────────
// Configuration
// ─────────────────────────────────────────────────────────────

/** Monitored snapshot endpoints, overridable per environment. */
export function getSnapshotEndpoints(env: Record<string, string | undefined> = process.env): SnapshotEndpointConfig[] {
  return [
    { name: 'mainnet', url: env.SNAPSHOT_MAINNET_URL || DEFAULT_MAINNET_SNAPSHOT_URL },
    { name: 'apothem', url: env.SNAPSHOT_APOTHEM_URL || DEFAULT_APOTHEM_SNAPSHOT_URL },
  ];
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const parsed = parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export interface SnapshotThresholds {
  staleWarnSeconds: number;
  staleCriticalSeconds: number;
  shrinkTolerancePercent: number;
}

export function getSnapshotThresholds(env: Record<string, string | undefined> = process.env): SnapshotThresholds {
  return {
    staleWarnSeconds: parsePositiveInt(env.SNAPSHOT_STALE_WARN_SECONDS, DEFAULT_STALE_WARN_SECONDS),
    staleCriticalSeconds: parsePositiveInt(env.SNAPSHOT_STALE_CRITICAL_SECONDS, DEFAULT_STALE_CRITICAL_SECONDS),
    shrinkTolerancePercent: parsePositiveInt(env.SNAPSHOT_SHRINK_TOLERANCE_PERCENT, DEFAULT_SHRINK_TOLERANCE_PERCENT),
  };
}

// ─────────────────────────────────────────────────────────────
// Pure assessment logic (unit tested without network/DB)
// ─────────────────────────────────────────────────────────────

/**
 * Classify one probe result. Age thresholds come from getSnapshotThresholds();
 * `previousSizeBytes` is the last size stored in the watchdog table (null on
 * the first observation, in which case no shrink verdict is possible).
 */
export function assessSnapshot(args: {
  reachable: boolean;
  lastModifiedMs: number | null;
  sizeBytes: number | null;
  previousSizeBytes: number | null;
  nowMs: number;
  staleWarnSeconds: number;
  staleCriticalSeconds: number;
  shrinkTolerancePercent: number;
}): SnapshotAssessment {
  const {
    reachable,
    lastModifiedMs,
    sizeBytes,
    previousSizeBytes,
    nowMs,
    staleWarnSeconds,
    staleCriticalSeconds,
    shrinkTolerancePercent,
  } = args;

  if (!reachable) {
    return { status: 'unreachable', ageSeconds: null, shrunk: false, shrinkPercent: null };
  }

  let shrunk = false;
  let shrinkPercent: number | null = null;
  if (sizeBytes !== null && previousSizeBytes !== null && previousSizeBytes > 0 && sizeBytes < previousSizeBytes) {
    shrinkPercent = ((previousSizeBytes - sizeBytes) / previousSizeBytes) * 100;
    shrunk = shrinkPercent > shrinkTolerancePercent;
  }

  if (lastModifiedMs === null || lastModifiedMs > nowMs) {
    // No Last-Modified header (or a clock-skewed future date) — freshness is
    // unknown, but the endpoint answers and size regressions still count.
    return { status: 'unknown', ageSeconds: null, shrunk, shrinkPercent };
  }

  const ageSeconds = Math.floor((nowMs - lastModifiedMs) / 1000);
  const status: SnapshotStatus =
    ageSeconds >= staleCriticalSeconds ? 'very_stale' :
    ageSeconds >= staleWarnSeconds ? 'stale' : 'ok';

  return { status, ageSeconds, shrunk, shrinkPercent };
}

// ─────────────────────────────────────────────────────────────
// Probing
// ─────────────────────────────────────────────────────────────

export interface SnapshotProbeResult {
  reachable: boolean;
  lastModified: Date | null;
  sizeBytes: number | null;
  error: string | null;
}

/** HEAD the snapshot URL and extract Last-Modified / Content-Length. Never throws. */
export async function probeSnapshotEndpoint(url: string, timeoutMs: number = PROBE_TIMEOUT_MS): Promise<SnapshotProbeResult> {
  try {
    const res = await fetch(url, {
      method: 'HEAD',
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      return { reachable: false, lastModified: null, sizeBytes: null, error: `HTTP ${res.status}` };
    }
    const lastModifiedRaw = res.headers.get('last-modified');
    const lastModifiedMs = lastModifiedRaw ? Date.parse(lastModifiedRaw) : NaN;
    const contentLengthRaw = res.headers.get('content-length');
    const sizeBytes = contentLengthRaw !== null && /^\d+$/.test(contentLengthRaw)
      ? Number(contentLengthRaw)
      : null;
    return {
      reachable: true,
      lastModified: Number.isFinite(lastModifiedMs) ? new Date(lastModifiedMs) : null,
      sizeBytes,
      error: null,
    };
  } catch (err: any) {
    return {
      reachable: false,
      lastModified: null,
      sizeBytes: null,
      error: err?.message ?? String(err),
    };
  }
}

// ─────────────────────────────────────────────────────────────
// Persistence + alerting
// ─────────────────────────────────────────────────────────────

export interface SnapshotRow {
  endpoint: string;
  url: string;
  reachable: boolean | null;
  last_modified_at: string | null;
  size_bytes: string | number | null;
  previous_size_bytes: string | number | null;
  status: SnapshotStatus;
  checked_at: string | null;
  last_error: string | null;
}

function alertFingerprint(kind: 'stale' | 'shrunk' | 'unreachable', endpoint: string): string {
  return `snapshot-${kind}-${endpoint}`;
}

async function raiseAlert(severity: 'warning' | 'critical', title: string, message: string, fingerprint: string): Promise<void> {
  await query(
    `INSERT INTO skynet.alerts
       (severity, title, message, status, fingerprint, triggered_at)
     VALUES ($1, $2, $3, 'active', $4, NOW())
     ON CONFLICT (fingerprint) DO UPDATE SET triggered_at = NOW(), status = 'active', message = EXCLUDED.message`,
    [severity, title, message, fingerprint]
  ).catch(() => {}); // alerts table may not exist yet
}

async function resolveAlert(fingerprint: string): Promise<void> {
  await query(
    `UPDATE skynet.alerts
        SET status = 'resolved', resolved_at = NOW()
      WHERE fingerprint = $1 AND status = 'active'`,
    [fingerprint]
  ).catch(() => {});
}

function formatAge(ageSeconds: number): string {
  const hours = Math.floor(ageSeconds / 3600);
  if (hours >= 48) return `${Math.floor(hours / 24)}d ${hours % 24}h`;
  if (hours >= 1) return `${hours}h ${Math.floor((ageSeconds % 3600) / 60)}m`;
  return `${Math.floor(ageSeconds / 60)}m`;
}

async function applyAlerts(
  endpoint: string,
  url: string,
  assessment: SnapshotAssessment,
  thresholds: SnapshotThresholds
): Promise<void> {
  // Unreachable — warning; resolves itself once the endpoint answers again.
  if (assessment.status === 'unreachable') {
    await raiseAlert(
      'warning',
      `Snapshot endpoint unreachable: ${endpoint}`,
      `The official ${endpoint} snapshot (${url}) did not answer a HEAD request. New nodes cannot download a snapshot.`,
      alertFingerprint('unreachable', endpoint)
    );
  } else {
    await resolveAlert(alertFingerprint('unreachable', endpoint));
  }

  // Stale — warning past the warn threshold, critical past the critical one.
  if (assessment.status === 'stale' || assessment.status === 'very_stale') {
    const critical = assessment.status === 'very_stale';
    await raiseAlert(
      critical ? 'critical' : 'warning',
      `${critical ? 'Snapshot severely stale' : 'Snapshot stale'}: ${endpoint}`,
      `The official ${endpoint} snapshot (${url}) is ${formatAge(assessment.ageSeconds ?? 0)} old ` +
        `(warn at ${thresholds.staleWarnSeconds}s, critical at ${thresholds.staleCriticalSeconds}s). ` +
        `Nodes bootstrapping from it will need a long catch-up sync.`,
      alertFingerprint('stale', endpoint)
    );
  } else {
    await resolveAlert(alertFingerprint('stale', endpoint));
  }

  // Shrunk — warning; a monotonically growing snapshot getting smaller means
  // a corrupt or truncated upload.
  if (assessment.shrunk) {
    await raiseAlert(
      'warning',
      `Snapshot shrunk: ${endpoint}`,
      `The official ${endpoint} snapshot (${url}) shrank by ${assessment.shrinkPercent?.toFixed(2)}% ` +
        `versus the previous observation. The file may be corrupt or truncated.`,
      alertFingerprint('shrunk', endpoint)
    );
  } else {
    await resolveAlert(alertFingerprint('shrunk', endpoint));
  }
}

async function recordCheck(endpoint: string, url: string, probe: SnapshotProbeResult, assessment: SnapshotAssessment): Promise<void> {
  await query(
    `INSERT INTO skynet.snapshot_watchdog
       (endpoint, url, reachable, last_modified_at, size_bytes, previous_size_bytes, status, checked_at, last_error, updated_at)
     VALUES ($1, $2, $3, $4, $5, NULL, $6, NOW(), $7, NOW())
     ON CONFLICT (endpoint) DO UPDATE SET
       url                 = EXCLUDED.url,
       reachable           = EXCLUDED.reachable,
       last_modified_at    = COALESCE(EXCLUDED.last_modified_at, skynet.snapshot_watchdog.last_modified_at),
       previous_size_bytes = CASE
           WHEN EXCLUDED.size_bytes IS NOT NULL
            AND EXCLUDED.size_bytes IS DISTINCT FROM skynet.snapshot_watchdog.size_bytes
           THEN skynet.snapshot_watchdog.size_bytes
           ELSE skynet.snapshot_watchdog.previous_size_bytes
         END,
       size_bytes          = COALESCE(EXCLUDED.size_bytes, skynet.snapshot_watchdog.size_bytes),
       status              = EXCLUDED.status,
       checked_at          = NOW(),
       last_error          = EXCLUDED.last_error,
       updated_at          = NOW()`,
    [
      endpoint,
      url,
      probe.reachable,
      probe.lastModified?.toISOString() ?? null,
      probe.sizeBytes,
      assessment.status,
      probe.error,
    ]
  ).catch((err: any) => {
    // Table may not exist yet (migration 138 not applied)
    if (!err?.message?.includes('does not exist')) {
      logger.error('[SnapshotWatchdog] Failed to record check', {
        endpoint,
        message: err?.message ?? String(err),
      });
    }
  });
}

// ─────────────────────────────────────────────────────────────
// Job entry points
// ─────────────────────────────────────────────────────────────

/**
 * One watchdog cycle: probe every configured endpoint, assess freshness,
 * persist, and raise/resolve alerts. Never throws — per-endpoint failures are
 * recorded as unreachable so one bad host cannot mask the others.
 */
export async function checkSnapshots(nowMs: number = Date.now()): Promise<void> {
  const endpoints = getSnapshotEndpoints();
  const thresholds = getSnapshotThresholds();

  // Previous sizes come from the assessment-time read so the pure assessor
  // stays testable; recordCheck then rotates them in the table.
  let previousSizes: Record<string, number | null> = {};
  try {
    const rows = await queryAll<{ endpoint: string; size_bytes: string | number | null }>(
      `SELECT endpoint, size_bytes FROM skynet.snapshot_watchdog`
    );
    for (const row of rows) {
      previousSizes[row.endpoint] = row.size_bytes === null ? null : Number(row.size_bytes);
    }
  } catch (err: any) {
    if (!err?.message?.includes('does not exist')) {
      logger.error('[SnapshotWatchdog] Failed to read previous state', {
        message: err?.message ?? String(err),
      });
    }
  }

  for (const { name, url } of endpoints) {
    const probe = await probeSnapshotEndpoint(url);
    const assessment = assessSnapshot({
      reachable: probe.reachable,
      lastModifiedMs: probe.lastModified?.getTime() ?? null,
      sizeBytes: probe.sizeBytes,
      previousSizeBytes: previousSizes[name] ?? null,
      nowMs,
      ...thresholds,
    });

    logger.info('[SnapshotWatchdog] Probe result', {
      endpoint: name,
      status: assessment.status,
      ageSeconds: assessment.ageSeconds,
      sizeBytes: probe.sizeBytes,
      shrunk: assessment.shrunk,
      error: probe.error,
    });

    await recordCheck(name, url, probe, assessment);
    await applyAlerts(name, url, assessment, thresholds);
  }
}

/**
 * Read the stored watchdog state for the API/UI. `storageReady` is false when
 * migration 138 has not been applied yet, so the panel can show a hint
 * instead of an empty table (mirrors /api/v1/network/rpc-health).
 */
export async function getSnapshotStates(): Promise<{ rows: SnapshotRow[]; storageReady: boolean }> {
  try {
    const rows = await queryAll<SnapshotRow>(
      `SELECT endpoint, url, reachable, last_modified_at, size_bytes, previous_size_bytes,
              status, checked_at, last_error
         FROM skynet.snapshot_watchdog
        ORDER BY endpoint`
    );
    return { rows, storageReady: true };
  } catch (err: any) {
    if (!err?.message?.includes('does not exist')) throw err;
    return { rows: [], storageReady: false };
  }
}

export function startSnapshotWatchdog(intervalMs: number = parsePositiveInt(process.env.SNAPSHOT_WATCHDOG_INTERVAL_MS, DEFAULT_POLL_INTERVAL_MS)): void {
  logger.info(`[SnapshotWatchdog] Starting snapshot freshness watchdog (${Math.round(intervalMs / 1000)}s interval)`);
  scheduleJob('SnapshotWatchdog', checkSnapshots, {
    intervalMs,
    initialDelayMs: 60_000, // let the app settle before the first probe
  });
}

export function stopSnapshotWatchdog(): void {
  // Timers are cleared centrally by stopAllManagedJobs() (#375); nothing
  // module-local to release.
}
