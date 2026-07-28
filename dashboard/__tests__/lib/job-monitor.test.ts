import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  JOB_FAILURE_ALERT_THRESHOLD,
  getAllJobStates,
  getJobState,
  markJobStarted,
  markJobStopped,
  reportJobRun,
  resetJobMonitor,
  scheduleJob,
  stopAllManagedJobs,
} from '@/lib/job-monitor';
import { mockQuery } from '@/lib/test-utils';
import { logger } from '@/lib/logger';

describe('job-monitor (#375)', () => {
  beforeEach(() => {
    resetJobMonitor();
    mockQuery.mockReset();
    mockQuery.mockResolvedValue({ rows: [] });
    vi.spyOn(logger, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    resetJobMonitor();
    vi.restoreAllMocks();
  });

  describe('markJobStarted / markJobStopped', () => {
    it('marks the job running and registers a watchdog entry with the expected interval', () => {
      markJobStarted('TestJob', 60_000);

      const state = getJobState('TestJob');
      expect(state?.running).toBe(true);
      expect(state?.startedAt).not.toBeNull();

      const registerCall = mockQuery.mock.calls.find(([sql]) =>
        String(sql).includes('INSERT INTO skynet.watchdog_jobs')
      );
      expect(registerCall).toBeDefined();
      expect(registerCall![1]).toEqual(['TestJob', 60]);
    });

    it('marks the job stopped', () => {
      markJobStarted('TestJob');
      markJobStopped('TestJob');
      expect(getJobState('TestJob')?.running).toBe(false);
    });

    it('returns null for a job that was never started', () => {
      expect(getJobState('Nope')).toBeNull();
    });
  });

  describe('reportJobRun', () => {
    it('records success timestamps and heartbeats the watchdog', () => {
      reportJobRun('TestJob', true);

      const state = getJobState('TestJob')!;
      expect(state.lastRunAt).not.toBeNull();
      expect(state.lastSuccessAt).not.toBeNull();
      expect(state.lastFailureAt).toBeNull();
      expect(state.consecutiveFailures).toBe(0);

      const heartbeat = mockQuery.mock.calls.find(
        ([sql, params]) =>
          String(sql).includes('skynet.watchdog_jobs') &&
          String(sql).includes('last_run_at') &&
          params?.[0] === 'TestJob'
      );
      expect(heartbeat).toBeDefined();
    });

    it('tracks consecutive failures with the last error message', () => {
      reportJobRun('TestJob', false, new Error('db down'));
      reportJobRun('TestJob', false, new Error('db still down'));

      const state = getJobState('TestJob')!;
      expect(state.consecutiveFailures).toBe(2);
      expect(state.lastFailureAt).not.toBeNull();
      expect(state.lastError).toBe('db still down');
      expect(state.lastSuccessAt).toBeNull();
    });

    it(`raises an alert after ${JOB_FAILURE_ALERT_THRESHOLD} consecutive failures`, () => {
      for (let i = 0; i < JOB_FAILURE_ALERT_THRESHOLD - 1; i++) {
        reportJobRun('TestJob', false, new Error('boom'));
      }
      expect(
        mockQuery.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO skynet.alerts'))
      ).toHaveLength(0);

      reportJobRun('TestJob', false, new Error('boom'));

      const alertCalls = mockQuery.mock.calls.filter(([sql]) =>
        String(sql).includes('INSERT INTO skynet.alerts')
      );
      expect(alertCalls).toHaveLength(1);
      expect(alertCalls[0][1]).toContain('job-failure-TestJob');
      // The dedup key is the partial unique index's own WHERE predicate, not
      // an app-side check — see lib/job-monitor.ts's raiseFailureAlert doc
      // and the real-database proof in job-monitor-alert-db.test.ts.
      expect(String(alertCalls[0][0])).toMatch(
        /ON CONFLICT \(fingerprint\) WHERE status = 'active'.*DO NOTHING/s
      );
    });

    it(`keeps attempting the alert on every failure past the threshold (>= not ===) — a job failing 50 times in a row must not go quiet after the first alert`, () => {
      // Defect: with `===` the alert was attempted exactly once per failure
      // streak, so a job failing well past the threshold alerted once and
      // then silently stopped trying. With `>=`, every tick past threshold
      // re-attempts the insert; Postgres's `ON CONFLICT ... DO NOTHING`
      // (matching the partial unique index's WHERE predicate) is what
      // actually deduplicates the row when one is already active — proven
      // against a real database, not this mock, in
      // job-monitor-alert-db.test.ts.
      for (let i = 0; i < JOB_FAILURE_ALERT_THRESHOLD; i++) {
        reportJobRun('TestJob', false, new Error('boom'));
      }
      const afterThreshold = mockQuery.mock.calls.filter(([sql]) =>
        String(sql).includes('INSERT INTO skynet.alerts')
      ).length;
      expect(afterThreshold).toBe(1);

      // 47 more consecutive failures (well past the threshold) — each tick
      // still calls raiseFailureAlert(); the fix is that it is NOT skipped.
      for (let i = 0; i < 47; i++) {
        reportJobRun('TestJob', false, new Error('still boom'));
      }
      const afterManyMore = mockQuery.mock.calls.filter(([sql]) =>
        String(sql).includes('INSERT INTO skynet.alerts')
      ).length;
      expect(afterManyMore).toBeGreaterThan(afterThreshold);

      const state = getJobState('TestJob')!;
      expect(state.consecutiveFailures).toBe(JOB_FAILURE_ALERT_THRESHOLD + 47);
    });

    it('logs loudly (never silently swallows) when the alerts INSERT itself fails', async () => {
      mockQuery.mockReset();
      const dbError = new Error('relation "skynet.alerts" does not exist');
      mockQuery.mockRejectedValue(dbError);

      for (let i = 0; i < JOB_FAILURE_ALERT_THRESHOLD; i++) {
        reportJobRun('TestJob', false, new Error('boom'));
      }
      // Flush the fire-and-forget query()'s rejection handler.
      await new Promise((r) => setTimeout(r, 0));

      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to raise failure alert for "TestJob"'),
        expect.any(Error)
      );
    });

    it('resolves the failure alert on recovery after an alert was raised', () => {
      for (let i = 0; i < JOB_FAILURE_ALERT_THRESHOLD; i++) {
        reportJobRun('TestJob', false, new Error('boom'));
      }
      mockQuery.mockClear();

      reportJobRun('TestJob', true);

      const state = getJobState('TestJob')!;
      expect(state.consecutiveFailures).toBe(0);
      expect(state.lastError).toBeNull();

      const resolveCall = mockQuery.mock.calls.find(
        ([sql, params]) =>
          String(sql).includes("SET status = 'resolved'") &&
          params?.[0] === 'job-failure-TestJob'
      );
      expect(resolveCall).toBeDefined();
    });

    it('logs loudly (never silently swallows) when resolving the failure alert fails', async () => {
      for (let i = 0; i < JOB_FAILURE_ALERT_THRESHOLD; i++) {
        reportJobRun('TestJob', false, new Error('boom'));
      }
      mockQuery.mockReset();
      mockQuery.mockRejectedValue(new Error('connection reset'));

      reportJobRun('TestJob', true);
      await new Promise((r) => setTimeout(r, 0));

      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to resolve failure alert for "TestJob"'),
        expect.any(Error)
      );
    });

    it('does not resolve anything when recovering from sub-threshold failures', () => {
      reportJobRun('TestJob', false, new Error('boom'));
      mockQuery.mockClear();
      reportJobRun('TestJob', true);

      expect(
        mockQuery.mock.calls.filter(([sql]) => String(sql).includes("SET status = 'resolved'"))
      ).toHaveLength(0);
    });
  });

  describe('scheduleJob', () => {
    it('runs immediately when runImmediately is set and records the run', async () => {
      vi.useFakeTimers();
      const fn = vi.fn();
      scheduleJob('SchedJob', fn, { intervalMs: 60_000, runImmediately: true });
      await vi.advanceTimersByTimeAsync(0);

      expect(fn).toHaveBeenCalledTimes(1);
      const state = getJobState('SchedJob')!;
      expect(state.running).toBe(true);
      expect(state.lastSuccessAt).not.toBeNull();
    });

    it('honours the initial delay before the first run', async () => {
      vi.useFakeTimers();
      const fn = vi.fn();
      scheduleJob('SchedJob', fn, { intervalMs: 60_000, initialDelayMs: 30_000 });

      await vi.advanceTimersByTimeAsync(29_999);
      expect(fn).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it('records failures without throwing when the job rejects', async () => {
      vi.useFakeTimers();
      const fn = vi.fn().mockRejectedValue(new Error('tick failed'));
      scheduleJob('SchedJob', fn, { intervalMs: 60_000, runImmediately: true });
      await vi.advanceTimersByTimeAsync(0);

      const state = getJobState('SchedJob')!;
      expect(state.consecutiveFailures).toBe(1);
      expect(state.lastError).toBe('tick failed');
    });

    it('skips overlapping runs while a tick is still in flight', async () => {
      vi.useFakeTimers();
      let resolveFn: (() => void) | null = null;
      const fn = vi.fn(() => new Promise<void>((res) => { resolveFn = res; }));
      scheduleJob('SchedJob', fn, { intervalMs: 10_000, runImmediately: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(fn).toHaveBeenCalledTimes(1);

      // Next interval fires while the first run is still pending — skipped.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fn).toHaveBeenCalledTimes(1);

      resolveFn!();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fn).toHaveBeenCalledTimes(2);
    });
  });

  describe('stopAllManagedJobs', () => {
    it('clears managed timers and marks jobs stopped', async () => {
      vi.useFakeTimers();
      const fn = vi.fn();
      scheduleJob('SchedJob', fn, { intervalMs: 10_000 });
      markJobStarted('ExternalJob');

      stopAllManagedJobs();

      await vi.advanceTimersByTimeAsync(60_000);
      expect(fn).not.toHaveBeenCalled();
      expect(getJobState('SchedJob')?.running).toBe(false);
      expect(getJobState('ExternalJob')?.running).toBe(false);
    });
  });

  describe('getAllJobStates', () => {
    it('returns a snapshot of every known job', () => {
      markJobStarted('A');
      reportJobRun('B', true);
      const names = getAllJobStates().map((s) => s.name).sort();
      expect(names).toEqual(['A', 'B']);
    });
  });
});
