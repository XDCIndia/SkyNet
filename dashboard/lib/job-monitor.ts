/**
 * Job Monitor — Issue #375: Background Jobs Failure Monitoring
 *
 * Central runtime registry for background jobs. Previously `getJobStatus()`
 * only echoed configuration state and failed jobs were invisible outside the
 * logs. This module tracks per-job execution state (last run / last success /
 * last failure / consecutive failures), writes watchdog heartbeats to
 * skynet.watchdog_jobs (migration 129) so /api/v2/watchdog can detect silent
 * jobs, and raises a deduped alert when a job fails repeatedly.
 *
 * All database writes are fire-and-forget: monitoring must never take a job
 * down, and the watchdog/alerts tables may not exist yet on older databases.
 */

import { query } from '@/lib/db';
import { logger } from '@/lib/logger';

export interface JobRuntimeState {
  name: string;
  running: boolean;
  startedAt: string | null;
  lastRunAt: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  consecutiveFailures: number;
  lastError: string | null;
}

/** Number of consecutive failures before an alert is raised. */
export const JOB_FAILURE_ALERT_THRESHOLD = 3;

interface InternalState extends JobRuntimeState {
  expectedIntervalMs: number | null;
}

const states = new Map<string, InternalState>();
const managedTimers = new Set<NodeJS.Timeout>();

function ensureState(name: string): InternalState {
  let s = states.get(name);
  if (!s) {
    s = {
      name,
      running: false,
      startedAt: null,
      lastRunAt: null,
      lastSuccessAt: null,
      lastFailureAt: null,
      consecutiveFailures: 0,
      lastError: null,
      expectedIntervalMs: null,
    };
    states.set(name, s);
  }
  return s;
}

// ─────────────────────────────────────────────────────────────
// Watchdog heartbeat (skynet.watchdog_jobs — /api/v2/watchdog)
// ─────────────────────────────────────────────────────────────

/** Register the job with the watchdog so an overdue check has an interval to compare against. */
function registerWatchdogEntry(name: string, expectedIntervalMs: number | null): void {
  const seconds =
    expectedIntervalMs && expectedIntervalMs > 0
      ? Math.max(1, Math.round(expectedIntervalMs / 1000))
      : null;
  query(
    `INSERT INTO skynet.watchdog_jobs (name, expected_interval_seconds)
     VALUES ($1, COALESCE($2, 300))
     ON CONFLICT (name) DO UPDATE SET
       expected_interval_seconds = COALESCE($2, skynet.watchdog_jobs.expected_interval_seconds)`,
    [name, seconds]
  ).catch(() => {}); // table may not exist yet (migration 129)
}

/** Record a successful run so the watchdog does not flag the job as overdue. */
function heartbeat(name: string): void {
  query(
    `INSERT INTO skynet.watchdog_jobs (name, last_run_at)
     VALUES ($1, NOW())
     ON CONFLICT (name) DO UPDATE SET last_run_at = NOW()`,
    [name]
  ).catch(() => {});
}

// ─────────────────────────────────────────────────────────────
// Failure alerting (deduped by fingerprint)
// ─────────────────────────────────────────────────────────────

/**
 * The only unique index on skynet.alerts.fingerprint is partial —
 * `idx_alerts_fingerprint_active UNIQUE (fingerprint) WHERE status = 'active'
 * AND fingerprint IS NOT NULL` (migration 038/113) — because a fingerprint
 * may legitimately be reused across time (fire, resolve, fire again).
 * Postgres cannot infer that partial index from a bare `ON CONFLICT
 * (fingerprint)`; it requires a `WHERE` clause on the ON CONFLICT target
 * that matches the index predicate exactly, or every insert raises 42P10
 * ("no unique or exclusion constraint matching the ON CONFLICT
 * specification"). That 42P10 is exactly what silently broke this alert for
 * every scheduleJob() consumer — verified against a throwaway database with
 * this table + index: the old `ON CONFLICT (fingerprint) DO UPDATE` errors
 * every time, this one does not.
 *
 * DO NOTHING (rather than DO UPDATE) is deliberate: while the job is still
 * failing there is already an active alert row for this fingerprint, and
 * re-touching triggered_at on every tick would re-notify on-call every
 * scheduleJob interval — noise, not signal. The row is only ever refreshed
 * once the prior alert resolves (see resolveFailureAlert), which removes it
 * from the partial index and lets a fresh failure streak insert cleanly.
 */
function raiseFailureAlert(state: InternalState): void {
  query(
    `INSERT INTO skynet.alerts
       (severity, title, message, status, fingerprint, triggered_at)
     VALUES ('critical', $1, $2, 'active', $3, NOW())
     ON CONFLICT (fingerprint) WHERE status = 'active' AND fingerprint IS NOT NULL
     DO NOTHING`,
    [
      `Background job failing: ${state.name}`,
      `Job "${state.name}" has failed ${state.consecutiveFailures} consecutive runs. ` +
        `Last error: ${state.lastError ?? 'unknown'}.`,
      `job-failure-${state.name}`,
    ]
  ).catch((err) => {
    // This used to be a silent `.catch(() => {})` — the exact reason a
    // broken INSERT (42P10) went unnoticed while SealingAccountability (and
    // every other scheduleJob consumer) failed repeatedly with zero alert
    // rows ever written. Never swallow this quietly again.
    logger.error(
      `[JobMonitor] Failed to raise failure alert for "${state.name}"`,
      err instanceof Error ? err : new Error(String(err))
    );
  });
}

function resolveFailureAlert(name: string): void {
  query(
    `UPDATE skynet.alerts
        SET status = 'resolved', resolved_at = NOW()
      WHERE fingerprint = $1 AND status = 'active'`,
    [`job-failure-${name}`]
  ).catch((err) => {
    logger.error(
      `[JobMonitor] Failed to resolve failure alert for "${name}"`,
      err instanceof Error ? err : new Error(String(err))
    );
  });
}

// ─────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────

/** Mark a job as started and register it with the watchdog. */
export function markJobStarted(name: string, expectedIntervalMs?: number): void {
  const s = ensureState(name);
  s.running = true;
  s.startedAt = new Date().toISOString();
  if (expectedIntervalMs) s.expectedIntervalMs = expectedIntervalMs;
  registerWatchdogEntry(name, s.expectedIntervalMs);
}

/** Mark a job as stopped. */
export function markJobStopped(name: string): void {
  ensureState(name).running = false;
}

/**
 * Record the outcome of one job execution. Successful runs heartbeat the
 * watchdog and resolve any open failure alert; failures count towards the
 * consecutive-failure threshold that raises an alert.
 */
export function reportJobRun(name: string, ok: boolean, error?: unknown): void {
  const s = ensureState(name);
  const now = new Date().toISOString();
  s.lastRunAt = now;

  if (ok) {
    const hadFailures = s.consecutiveFailures;
    s.consecutiveFailures = 0;
    s.lastSuccessAt = now;
    s.lastError = null;
    heartbeat(name);
    if (hadFailures >= JOB_FAILURE_ALERT_THRESHOLD) resolveFailureAlert(name);
    return;
  }

  s.lastFailureAt = now;
  s.consecutiveFailures += 1;
  s.lastError = error instanceof Error ? error.message : String(error ?? 'unknown error');
  logger.error(`[JobMonitor] Background job "${name}" failed (${s.consecutiveFailures} consecutive)`, {
    error: s.lastError,
  });
  // >= (not ===): with strict equality the alert was attempted exactly once
  // per failure streak, so a job failing 50 times in a row alerted once and
  // then went quiet for the remaining 47 runs. raiseFailureAlert() is safe
  // to call every tick past the threshold — the DO NOTHING upsert above
  // means only the first call after the streak began actually inserts a row.
  if (s.consecutiveFailures >= JOB_FAILURE_ALERT_THRESHOLD) raiseFailureAlert(s);
}

export interface ScheduleJobOptions {
  intervalMs: number;
  /** Delay before the first run (defaults to running on the first interval tick). */
  initialDelayMs?: number;
  /** Run once immediately at startup. */
  runImmediately?: boolean;
}

/**
 * Schedule a job on a managed interval. Each run is timed and reported to the
 * job monitor; overlapping runs are skipped. All timers are registered so
 * `stopAllManagedJobs()` can clear them (issue #375: previously
 * `stopBackgroundJobs()` did not clear any interval).
 */
export function scheduleJob(
  name: string,
  fn: () => void | Promise<void>,
  opts: ScheduleJobOptions
): void {
  markJobStarted(name, opts.intervalMs);

  let inFlight = false;
  const tick = async (): Promise<void> => {
    if (inFlight) return;
    inFlight = true;
    try {
      await fn();
      reportJobRun(name, true);
    } catch (err) {
      reportJobRun(name, false, err);
    } finally {
      inFlight = false;
    }
  };

  managedTimers.add(setInterval(tick, opts.intervalMs));

  if (opts.runImmediately) {
    void tick();
  } else if (opts.initialDelayMs && opts.initialDelayMs > 0) {
    const boot = setTimeout(() => {
      managedTimers.delete(boot);
      void tick();
    }, opts.initialDelayMs);
    managedTimers.add(boot);
  }
}

/** Clear every managed timer and mark all jobs stopped. */
export function stopAllManagedJobs(): void {
  for (const t of managedTimers) {
    clearInterval(t);
    clearTimeout(t);
  }
  managedTimers.clear();
  for (const s of states.values()) s.running = false;
}

/** Runtime state for one job, or null if it has never been started. */
export function getJobState(name: string): JobRuntimeState | null {
  const s = states.get(name);
  if (!s) return null;
  const { expectedIntervalMs: _ignored, ...pub } = s;
  return pub;
}

/** Runtime state for every job known to the monitor. */
export function getAllJobStates(): JobRuntimeState[] {
  return [...states.values()].map((s) => {
    const { expectedIntervalMs: _ignored, ...pub } = s;
    return pub;
  });
}

/** Test helper: clear all timers and state. */
export function resetJobMonitor(): void {
  stopAllManagedJobs();
  states.clear();
}
