import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { GET } from '@/app/api/v1/admin/jobs/status/route';
import { createAuthenticatedRequest } from '@/lib/test-utils';
import { startBackgroundJobs, stopBackgroundJobs } from '@/services/background-jobs';
import { resetJobMonitor } from '@/lib/job-monitor';

describe('GET /api/v1/admin/jobs/status (#375)', () => {
  beforeEach(() => {
    resetJobMonitor();
  });

  afterEach(() => {
    stopBackgroundJobs();
    resetJobMonitor();
  });

  it('requires authentication', async () => {
    const req = new Request('http://localhost/api/v1/admin/jobs/status');
    const res = await GET(req as unknown as import('next/server').NextRequest);
    expect(res.status).toBe(401);
  });

  it('returns job runtime state for all configured jobs', async () => {
    const req = createAuthenticatedRequest('GET', 'http://localhost/api/v1/admin/jobs/status');
    const res = await GET(req);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(Array.isArray(body.jobs)).toBe(true);
    expect(body.jobs.length).toBeGreaterThan(0);

    const job = body.jobs[0];
    expect(job).toHaveProperty('name');
    expect(job).toHaveProperty('enabled');
    expect(job).toHaveProperty('running');
    expect(job).toHaveProperty('lastRunAt');
    expect(job).toHaveProperty('lastSuccessAt');
    expect(job).toHaveProperty('lastFailureAt');
    expect(job).toHaveProperty('consecutiveFailures');
    expect(job).toHaveProperty('lastError');
  });

  it('reports running=true after jobs are started', async () => {
    startBackgroundJobs();

    const req = createAuthenticatedRequest('GET', 'http://localhost/api/v1/admin/jobs/status');
    const res = await GET(req);
    const body = await res.json();

    const runningCount = body.jobs.filter((j: any) => j.running).length;
    expect(runningCount).toBeGreaterThan(0);
  });
});
