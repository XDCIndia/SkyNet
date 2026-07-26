/**
 * Tests for issue #754 — RPC load-test ingestion + history API route.
 *
 *   GET  /api/v1/network/loadtests  — ingested run history
 *   POST /api/v1/network/loadtests  — ingest one finished run
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  GET as listRuns,
  POST as ingestRun,
} from '@/app/api/v1/network/loadtests/route';
import { createMockRequest, createAuthenticatedRequest, mockQuery } from '@/lib/test-utils';
import { LOADTEST_RESULT_VERSION } from '@/lib/rpc-loadtest';

const DASHBOARD_READ = { headers: { 'x-dashboard-read': '1' } };

function validRunBody(): Record<string, unknown> {
  const stats = {
    count: 600,
    okCount: 598,
    errorCount: 2,
    errorRatePct: 0.33,
    latencyMinMs: 4,
    latencyMeanMs: 42.1,
    latencyP50Ms: 38,
    latencyP95Ms: 95,
    latencyP99Ms: 120,
    latencyMaxMs: 300,
  };
  return {
    resultVersion: LOADTEST_RESULT_VERSION,
    scenarioId: 'read-heavy',
    scenarioVersion: 1,
    seed: 'skynet-754-read-heavy-v1',
    endpointUrl: 'https://rpc.xdc.org',
    region: 'local',
    startedAt: '2026-07-26T10:00:00.000Z',
    finishedAt: '2026-07-26T10:01:00.000Z',
    durationMs: 60_000,
    totalRequests: 600,
    concurrency: 8,
    overall: { ...stats, throughputRps: 9.97 },
    methods: [{ method: 'eth_blockNumber', ...stats }],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('GET /api/v1/network/loadtests (#754)', () => {
  it('lists ingested runs newest-first', async () => {
    mockQuery.mockResolvedValueOnce([
      {
        id: '3',
        scenario_id: 'read-heavy',
        scenario_version: 1,
        seed: 'skynet-754-read-heavy-v1',
        endpoint_url: 'https://rpc.xdc.org',
        region: 'local',
        started_at: '2026-07-26T10:00:00.000Z',
        duration_ms: '60000',
        total_requests: '600',
        concurrency: '8',
        ok_count: '598',
        error_count: '2',
        throughput_rps: '9.97',
        latency_p50_ms: '38.00',
        latency_p95_ms: '95.00',
        latency_p99_ms: '120.00',
        summary: { overall: {}, methods: [] },
      },
    ]);

    const res = await listRuns(
      createMockRequest('GET', '/api/v1/network/loadtests', DASHBOARD_READ)
    );
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.persisted).toBe(true);
    expect(data.data.runs).toHaveLength(1);
    expect(data.data.runs[0]).toMatchObject({
      id: 3,
      scenarioId: 'read-heavy',
      totalRequests: 600,
      throughputRps: 9.97,
    });
  });

  it('degrades with persisted:false when migration 164 is missing', async () => {
    mockQuery.mockRejectedValueOnce({ code: '42P01', message: 'relation does not exist' });

    const res = await listRuns(
      createMockRequest('GET', '/api/v1/network/loadtests', DASHBOARD_READ)
    );
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.persisted).toBe(false);
    expect(data.data.runs).toEqual([]);
  });

  it('rejects an invalid limit and a malformed endpoint filter', async () => {
    let res = await listRuns(
      createMockRequest('GET', '/api/v1/network/loadtests?limit=0', DASHBOARD_READ)
    );
    expect(res.status).toBe(400);

    res = await listRuns(
      createMockRequest('GET', '/api/v1/network/loadtests?limit=101', DASHBOARD_READ)
    );
    expect(res.status).toBe(400);

    res = await listRuns(
      createMockRequest('GET', '/api/v1/network/loadtests?endpoint=notaurl', DASHBOARD_READ)
    );
    expect(res.status).toBe(400);
  });

  it('returns 500 on unexpected database errors', async () => {
    mockQuery.mockRejectedValueOnce(new Error('connection refused'));

    const res = await listRuns(
      createMockRequest('GET', '/api/v1/network/loadtests', DASHBOARD_READ)
    );
    expect(res.status).toBe(500);
  });
});

describe('POST /api/v1/network/loadtests (#754)', () => {
  it('requires authentication', async () => {
    const res = await ingestRun(
      createMockRequest('POST', '/api/v1/network/loadtests', { body: validRunBody() })
    );
    expect(res.status).toBe(401);
  });

  it('validates the payload and reports every problem', async () => {
    const res = await ingestRun(
      createAuthenticatedRequest('POST', '/api/v1/network/loadtests', {
        body: { resultVersion: 'v0', endpointUrl: 'ftp://x' },
      })
    );
    const data = await res.json();

    expect(res.status).toBe(400);
    expect(data.success).toBe(false);
    expect(Array.isArray(data.details)).toBe(true);
    expect(data.details.length).toBeGreaterThan(1);
  });

  it('ingests a valid run and returns the stored id', async () => {
    mockQuery.mockResolvedValueOnce([{ id: 42 }]);

    const res = await ingestRun(
      createAuthenticatedRequest('POST', '/api/v1/network/loadtests', { body: validRunBody() })
    );
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data).toMatchObject({ id: 42, persisted: true });

    // insert binds: scenario id, version, seed, endpoint, region, ...
    const [sql, params] = mockQuery.mock.calls[0]!;
    expect(String(sql)).toContain('skynet.rpc_loadtest_runs');
    expect(params[0]).toBe('read-heavy');
    expect(params[3]).toBe('https://rpc.xdc.org');
  });

  it('drops raw samples instead of persisting them', async () => {
    mockQuery.mockResolvedValueOnce([{ id: 1 }]);

    const body = {
      ...validRunBody(),
      samples: [{ seq: 0, method: 'eth_blockNumber', ok: true, latencyMs: 5, error: null }],
    };
    const res = await ingestRun(
      createAuthenticatedRequest('POST', '/api/v1/network/loadtests', { body })
    );
    expect(res.status).toBe(200);

    const [, params] = mockQuery.mock.calls[0]!;
    expect(JSON.stringify(params)).not.toContain('"samples"');
  });

  it('answers 503 when migration 164 is missing', async () => {
    mockQuery.mockRejectedValueOnce({ code: '42P01', message: 'relation does not exist' });

    const res = await ingestRun(
      createAuthenticatedRequest('POST', '/api/v1/network/loadtests', { body: validRunBody() })
    );
    const data = await res.json();

    expect(res.status).toBe(503);
    expect(data.data).toBeUndefined();
    expect(data.persisted).toBe(false);
  });
});
