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
const ORIGINAL_PHASE = process.env.NEXT_PHASE;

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
  if (ORIGINAL_PHASE === undefined) {
    delete process.env.NEXT_PHASE;
  } else {
    process.env.NEXT_PHASE = ORIGINAL_PHASE;
  }
});

describe('server-init — background jobs gating (#167)', () => {
  it('does NOT run jobs in-process by default (opt-in, #1095)', async () => {
    delete process.env.RUN_BACKGROUND_JOBS;
    const jobs = await import('@/services/background-jobs');
    const { shouldRunBackgroundJobsInProcess } = await import('@/lib/server-init');

    expect(shouldRunBackgroundJobsInProcess()).toBe(false);
    expect(vi.mocked(jobs.startBackgroundJobs)).not.toHaveBeenCalled();
  });

  it('runs jobs in-process when RUN_BACKGROUND_JOBS=true', async () => {
    process.env.RUN_BACKGROUND_JOBS = 'true';
    const jobs = await import('@/services/background-jobs');
    await import('@/lib/server-init');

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
    expect(shouldRunBackgroundJobsInProcess({} as Record<string, string | undefined>)).toBe(false);
    expect(shouldRunBackgroundJobsInProcess({ RUN_BACKGROUND_JOBS: 'true' } as Record<string, string | undefined>)).toBe(true);
    expect(shouldRunBackgroundJobsInProcess({ RUN_BACKGROUND_JOBS: 'false' } as Record<string, string | undefined>)).toBe(false);
  });
});

// #1030: a bare `npm run build` used to boot the whole scheduler suite. Next
// imports the root layout in every build worker to collect page data, and
// app/layout.tsx imports lib/server-init unconditionally, so each worker
// started ~36 jobs against whatever database .env pointed at. A real deploy
// logged seven of them failing with "Circuit breaker 'database' is OPEN", and
// an earlier build spawned 19 workers and saturated a connection limit. Some
// of those jobs write, so on a quieter database they would have succeeded.
//
// deploy.sh now passes RUN_BACKGROUND_JOBS=false explicitly, but that makes
// the safe path depend on every caller remembering it. NEXT_PHASE is set by
// Next itself, so the refusal is structural.
describe('server-init — never runs jobs during next build (#1030)', () => {
  const env = (o: Record<string, string | undefined>) => o as Record<string, string | undefined>;

  it('skips jobs during a production build even without RUN_BACKGROUND_JOBS', async () => {
    const { shouldRunBackgroundJobsInProcess } = await import('@/lib/server-init');
    expect(
      shouldRunBackgroundJobsInProcess(env({ NEXT_PHASE: 'phase-production-build' }))
    ).toBe(false);
  });

  it('skips jobs during a build even when RUN_BACKGROUND_JOBS=true is set explicitly', async () => {
    // An operator opting in must not be able to opt into a scheduler inside a
    // build worker — there is no legitimate reason to want one there.
    const { shouldRunBackgroundJobsInProcess } = await import('@/lib/server-init');
    expect(
      shouldRunBackgroundJobsInProcess(
        env({ NEXT_PHASE: 'phase-production-build', RUN_BACKGROUND_JOBS: 'true' })
      )
    ).toBe(false);
  });

  it('does NOT suppress jobs in the other Next phases', async () => {
    // Only the production build is excluded. With the opt-in flag set, the
    // running app (`phase-production-server`) must still start its jobs.
    const { shouldRunBackgroundJobsInProcess } = await import('@/lib/server-init');
    const on = { RUN_BACKGROUND_JOBS: 'true' };
    expect(shouldRunBackgroundJobsInProcess(env({ ...on, NEXT_PHASE: 'phase-production-server' }))).toBe(true);
    expect(shouldRunBackgroundJobsInProcess(env({ ...on, NEXT_PHASE: 'phase-development-server' }))).toBe(true);
  });

  it('actually prevents startBackgroundJobs() at import time during a build', async () => {
    // The predicate returning false is not the guarantee that matters — the
    // guarantee is that importing this module during a build starts nothing.
    process.env.NEXT_PHASE = 'phase-production-build';
    delete process.env.RUN_BACKGROUND_JOBS;

    const jobs = await import('@/services/background-jobs');
    await import('@/lib/server-init');

    expect(vi.mocked(jobs.startBackgroundJobs)).not.toHaveBeenCalled();
  });
});

// The env flag is only half the fix; the other half is that deploy.sh passes
// it. Asserting on the script text is coarse, but this is the file that runs
// against production, and it regressed silently once already.
describe('deploy.sh builds with background jobs disabled (#1030)', () => {
  it('passes RUN_BACKGROUND_JOBS=false to the build step', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const script = fs.readFileSync(
      path.resolve(__dirname, '../../scripts/deploy.sh'),
      'utf-8'
    );

    // The build invocation must carry the flag. Matching the invocation rather
    // than "does the string appear anywhere" — it appears in comments too.
    const buildInvocation = script
      .split('\n')
      .find((l) => /^\s*if\s+!\s+.*npm run build/.test(l));

    expect(buildInvocation, 'could not find the build invocation in deploy.sh').toBeTruthy();
    expect(buildInvocation).toContain('RUN_BACKGROUND_JOBS=false');
  });
});
