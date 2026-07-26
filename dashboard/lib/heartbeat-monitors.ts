/**
 * Heartbeat Monitors — Issue #694: dead-man's-switch for operator cron jobs
 *
 * External cron jobs (scripts/backup-restore.sh, scripts/data-retention.sh,
 * and any operator job) cannot be watched by the in-process job monitor
 * (lib/job-monitor.ts), so each one gets a monitor row in
 * skynet.heartbeat_monitors (migration 137) with a secret push token. The
 * job pings POST/GET /api/v1/heartbeat/:token on success; when no ping
 * arrives within expected_interval_seconds + grace_seconds,
 * checkHeartbeatMonitors() raises a deduped critical alert — a silently
 * broken cron job is indistinguishable from a healthy one without this.
 *
 * Tokens are 32 random bytes shown once at creation; only the SHA-256 hash
 * is stored (same convention as api_keys.key_hash, migration 121).
 */

import crypto from 'crypto';
import { query } from '@/lib/db';
import { logger } from '@/lib/logger';

// ─────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────

export interface HeartbeatMonitor {
  id: number;
  name: string;
  description: string | null;
  expectedIntervalSeconds: number;
  graceSeconds: number;
  lastPingAt: string | null;
  enabled: boolean;
  createdAt: string;
}

export type HeartbeatStatus = 'ok' | 'late' | 'never' | 'disabled';

export interface HeartbeatMonitorStatus extends HeartbeatMonitor {
  status: HeartbeatStatus;
  secondsSinceLastPing: number | null;
}

export interface CreateMonitorInput {
  name: string;
  description?: string;
  expectedIntervalSeconds: number;
  graceSeconds?: number;
}

/** Token format accepted by the push endpoint: 64 lowercase hex chars. */
export const HEARTBEAT_TOKEN_PATTERN = /^[a-f0-9]{64}$/;

/** Bounds enforced on monitor configuration. */
export const MIN_INTERVAL_SECONDS = 60;
export const MAX_INTERVAL_SECONDS = 30 * 24 * 3600; // 30 days
export const MAX_GRACE_SECONDS = 24 * 3600; // 1 day
export const DEFAULT_GRACE_SECONDS = 300;

// ─────────────────────────────────────────────────────────────
// Tokens
// ─────────────────────────────────────────────────────────────

/** Generate a new push token. Returned once at creation; never stored. */
export function generateToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

/** SHA-256 hex of a push token — the only form persisted or queried. */
export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

// ─────────────────────────────────────────────────────────────
// Status computation (pure, unit-testable)
// ─────────────────────────────────────────────────────────────

/** Compute the health status of one monitor at a point in time. */
export function computeStatus(
  monitor: Pick<
    HeartbeatMonitor,
    'enabled' | 'lastPingAt' | 'expectedIntervalSeconds' | 'graceSeconds'
  >,
  now: Date = new Date()
): { status: HeartbeatStatus; secondsSinceLastPing: number | null } {
  if (!monitor.enabled) {
    return { status: 'disabled', secondsSinceLastPing: null };
  }
  if (!monitor.lastPingAt) {
    return { status: 'never', secondsSinceLastPing: null };
  }
  const secondsSinceLastPing = Math.max(
    0,
    Math.floor((now.getTime() - new Date(monitor.lastPingAt).getTime()) / 1000)
  );
  const overdueAfter = monitor.expectedIntervalSeconds + monitor.graceSeconds;
  return {
    status: secondsSinceLastPing > overdueAfter ? 'late' : 'ok',
    secondsSinceLastPing,
  };
}

// ─────────────────────────────────────────────────────────────
// Row mapping
// ─────────────────────────────────────────────────────────────

function mapRow(row: any): HeartbeatMonitor {
  return {
    id: Number(row.id),
    name: row.name,
    description: row.description ?? null,
    expectedIntervalSeconds: Number(row.expected_interval_seconds),
    graceSeconds: Number(row.grace_seconds),
    lastPingAt: row.last_ping_at ? new Date(row.last_ping_at).toISOString() : null,
    enabled: Boolean(row.enabled),
    createdAt: new Date(row.created_at).toISOString(),
  };
}

// ─────────────────────────────────────────────────────────────
// Monitor management
// ─────────────────────────────────────────────────────────────

/**
 * Create a monitor and return it together with its plaintext push token.
 * The token is only available here — the database stores just its hash.
 */
export async function createMonitor(
  input: CreateMonitorInput
): Promise<{ monitor: HeartbeatMonitor; token: string }> {
  const token = generateToken();
  const grace = input.graceSeconds ?? DEFAULT_GRACE_SECONDS;
  const result = await query(
    `INSERT INTO skynet.heartbeat_monitors
       (name, token_hash, description, expected_interval_seconds, grace_seconds)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, name, description, expected_interval_seconds, grace_seconds,
               last_ping_at, enabled, created_at`,
    [
      input.name,
      hashToken(token),
      input.description ?? null,
      input.expectedIntervalSeconds,
      grace,
    ]
  );
  return { monitor: mapRow(result.rows[0]), token };
}

/** List all monitors with their computed health status. */
export async function listMonitors(): Promise<HeartbeatMonitorStatus[]> {
  const result = await query(
    `SELECT id, name, description, expected_interval_seconds, grace_seconds,
            last_ping_at, enabled, created_at
       FROM skynet.heartbeat_monitors
      ORDER BY name`
  );
  const now = new Date();
  return result.rows.map((row: any) => {
    const monitor = mapRow(row);
    return { ...monitor, ...computeStatus(monitor, now) };
  });
}

// ─────────────────────────────────────────────────────────────
// Ping recording
// ─────────────────────────────────────────────────────────────

/**
 * Record a ping for the monitor owning `token`. Returns the monitor's name,
 * or null when the token is unknown. A ping also resolves any open
 * missed-ping alert for the monitor (recovery).
 */
export async function recordPing(token: string): Promise<{ name: string } | null> {
  const result = await query(
    `UPDATE skynet.heartbeat_monitors
        SET last_ping_at = NOW(), updated_at = NOW()
      WHERE token_hash = $1
      RETURNING id, name`,
    [hashToken(token)]
  );
  if (result.rows.length === 0) return null;

  const { id, name } = result.rows[0];
  await resolveMissedAlert(Number(id));
  return { name };
}

// ─────────────────────────────────────────────────────────────
// Alerting
// ─────────────────────────────────────────────────────────────

function missedFingerprint(id: number): string {
  return `heartbeat-missed-${id}`;
}

async function resolveMissedAlert(id: number): Promise<void> {
  await query(
    `UPDATE skynet.alerts
        SET status = 'resolved', resolved_at = NOW()
      WHERE fingerprint = $1 AND status = 'active'`,
    [missedFingerprint(id)]
  ).catch(() => {}); // alerts table may not exist yet on older databases
}

/**
 * Dead-man's-switch evaluation: raise a deduped critical alert for every
 * enabled monitor whose ping is overdue (or never arrived), and resolve
 * alerts for monitors that recovered or were disabled. Returns the names of
 * monitors currently alerting.
 */
export async function checkHeartbeatMonitors(): Promise<string[]> {
  const monitors = await listMonitors();
  const alerting: string[] = [];

  for (const monitor of monitors) {
    const overdue = monitor.status === 'late' || monitor.status === 'never';
    if (overdue) {
      alerting.push(monitor.name);
      const message =
        monitor.status === 'never'
          ? `Job "${monitor.name}" has never pinged its heartbeat monitor ` +
            `(expected every ${monitor.expectedIntervalSeconds}s + ${monitor.graceSeconds}s grace).`
          : `Job "${monitor.name}" last pinged ${monitor.secondsSinceLastPing}s ago ` +
            `(expected every ${monitor.expectedIntervalSeconds}s + ${monitor.graceSeconds}s grace).`;
      await query(
        `INSERT INTO skynet.alerts
           (severity, title, message, status, fingerprint, triggered_at)
         VALUES ('critical', $1, $2, 'active', $3, NOW())
         ON CONFLICT (fingerprint) DO UPDATE SET
           message = EXCLUDED.message, triggered_at = NOW(), status = 'active'`,
        [`Heartbeat missed: ${monitor.name}`, message, missedFingerprint(monitor.id)]
      ).catch((err) => {
        logger.warn('[HeartbeatMonitors] Failed to raise missed-ping alert', {
          monitor: monitor.name,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    } else {
      // ok or disabled — close any stale missed-ping alert.
      await resolveMissedAlert(monitor.id);
    }
  }

  return alerting;
}
