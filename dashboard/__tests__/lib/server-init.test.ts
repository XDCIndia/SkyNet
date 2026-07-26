import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Regression tests for #167: the web process must skip its in-process
// background jobs when RUN_BACKGROUND_JOBS=false so they can run in the
// standalone worker (worker.ts) without double-firing.

vi.mock('@/services/background-jobs', () => ({
  startBackgroundJobs: vi.fn(),
  stopBackgroundJobs: vi.fn(),
  getJobStatus: vi.fn(() => []),
}));

const ORIGINAL = process.env.RUN_BACKGROUND_JOBS;

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
});

afterEach(() => {
  if (ORIGINAL === undefined) {
    delete process.env.RUN_BACKGROUND_JOBS;
  } else {
    process.env.RUN_BACKGROUND_JOBS = ORIGINAL;
  }
});

describe('server-init — background jobs gating (#167)', () => {
  it('runs jobs in-process by default (backwards compatible)', async () => {
    delete process.env.RUN_BACKGROUND_JOBS;
    const jobs = await import('@/services/background-jobs');
    const { shouldRunBackgroundJobsInProcess } = await import('@/lib/server-init');

    expect(shouldRunBackgroundJobsInProcess()).toBe(true);
    expect(vi.mocked(jobs.startBackgroundJobs)).toHaveBeenCalledTimes(1);
  });

  it('skips jobs when RUN_BACKGROUND_JOBS=false', async () => {
    process.env.RUN_BACKGROUND_JOBS = 'false';
    const jobs = await import('@/services/background-jobs');
    const { shouldRunBackgroundJobsInProcess } = await import('@/lib/server-init');

    expect(shouldRunBackgroundJobsInProcess()).toBe(false);
    expect(vi.mocked(jobs.startBackgroundJobs)).not.toHaveBeenCalled();
  });

  it('honours an explicit env snapshot passed to the predicate', async () => {
    const { shouldRunBackgroundJobsInProcess } = await import('@/lib/server-init');
    expect(shouldRunBackgroundJobsInProcess({} as Record<string, string | undefined>)).toBe(true);
    expect(shouldRunBackgroundJobsInProcess({ RUN_BACKGROUND_JOBS: 'true' } as Record<string, string | undefined>)).toBe(true);
    expect(shouldRunBackgroundJobsInProcess({ RUN_BACKGROUND_JOBS: 'false' } as Record<string, string | undefined>)).toBe(false);
  });
});
