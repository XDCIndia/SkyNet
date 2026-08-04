import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET, POST } from '@/app/api/v1/developer/usage/route';
import { createMockRequest, createAuthenticatedRequest, mockQuery } from '@/lib/test-utils';

const usageRow = {
  key_label: 'integrator-a',
  endpoint: '/api/v1/nodes',
  method: 'GET',
  status_code: 200,
  ok: true,
  latency_ms: 120,
  ts: '2026-07-27T00:00:00.000Z',
};

describe('GET /api/v1/developer/usage (#670)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns per-key aggregates, endpoint breakdown and quota status', async () => {
    mockQuery.mockResolvedValueOnce([
      usageRow,
      { ...usageRow, key_label: 'integrator-b', latency_ms: 80 },
    ]); // window rows
    mockQuery.mockResolvedValueOnce([
      { key_label: 'integrator-a', requests: '10' },
      { key_label: 'integrator-b', requests: '5' },
    ]); // trailing-30-day counts
    mockQuery.mockResolvedValueOnce({ rows: [{ has_ever_recorded: true }] }); // #883 everRecordedResult

    const req = createMockRequest('GET', '/api/v1/developer/usage', {
      headers: { 'x-dashboard-read': '1' },
    });

    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.window).toBe('24h');
    expect(data.data.storageReady).toBe(true);

    expect(data.data.keys).toHaveLength(2);
    expect(data.data.keys[0].keyLabel).toBe('integrator-a');
    expect(data.data.keys[0].requests).toBe(1);
    expect(data.data.keys[0].share).toBeCloseTo(0.5);

    expect(data.data.endpoints[0].endpoint).toBe('/api/v1/nodes');
    expect(data.data.endpoints[0].requests).toBe(2);

    expect(data.data.quota.severity).toBe('ok');
    expect(data.data.quota.monthlyQuota).toBe(1_000_000);
  });

  it('applies the key filter to the window query', async () => {
    mockQuery.mockResolvedValueOnce([usageRow]);
    mockQuery.mockResolvedValueOnce([{ key_label: 'integrator-a', requests: '1' }]);
    mockQuery.mockResolvedValueOnce({ rows: [{ has_ever_recorded: true }] }); // #883 everRecordedResult

    const req = createMockRequest('GET', '/api/v1/developer/usage?key=integrator-a', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    expect(res.status).toBe(200);

    const windowQuery = mockQuery.mock.calls[0];
    expect(String(windowQuery[0])).toContain('key_label = $2');
    expect(windowQuery[1]).toEqual(['24 hours', 'integrator-a']);
  });

  it('rejects an invalid window', async () => {
    const req = createMockRequest('GET', '/api/v1/developer/usage?window=5m', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    expect(res.status).toBe(400);
  });

  it('rejects an invalid key filter', async () => {
    const req = createMockRequest('GET', '/api/v1/developer/usage?key=bad%20key!', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    expect(res.status).toBe(400);
  });

  it('rejects an invalid API key when one is presented', async () => {
    const res = await GET(
      createAuthenticatedRequest('GET', '/api/v1/developer/usage', { apiKey: 'wrong_key' })
    );
    expect(res.status).toBe(401);
  });

  it('degrades gracefully when the usage table does not exist yet', async () => {
    mockQuery.mockRejectedValueOnce(
      new Error('relation "skynet.api_usage_events" does not exist')
    );

    const req = createMockRequest('GET', '/api/v1/developer/usage', {
      headers: { 'x-dashboard-read': '1' },
    });

    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.storageReady).toBe(false);
    expect(data.data.keys).toEqual([]);
    // #883: a missing table is a distinct state from "measured but empty" —
    // both should read as unmeasured, but for different reasons.
    expect(data.data.measured).toBe(false);
  });
});

/**
 * #883 — skynet.api_usage_events exists (migration 202 applied) but nothing
 * has ever written to it: the ingest handler at POST
 * /api/v1/developer/usage exists, but nothing calls it (see #887 item 1).
 * Before this fix, `storageReady: true` plus `keys: [], quota.severity:
 * 'ok'` read as "the metering pipeline works and every key is comfortably
 * under quota" — a fabricated healthy verdict computed from zero measured
 * events, distinct from (and worse than) the "table doesn't exist yet"
 * case already covered above.
 */
describe('GET /api/v1/developer/usage — measured/unmeasured contract (#883)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reports measured: false with a reason naming the actual cause when api_usage_events has never been written', async () => {
    mockQuery.mockResolvedValueOnce([]); // window rows — empty
    mockQuery.mockResolvedValueOnce([]); // trailing-30-day counts — empty
    mockQuery.mockResolvedValueOnce({ rows: [{ has_ever_recorded: false }] }); // everRecordedResult

    const req = createMockRequest('GET', '/api/v1/developer/usage', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.storageReady).toBe(true); // table exists — this is not the missing-table case
    expect(data.data.measured).toBe(false);
    expect(data.data.unmeasuredReason).toMatch(/no writer for skynet\.api_usage_events/);
    expect(data.data.unmeasuredReason).toMatch(/POST \/api\/v1\/developer\/usage/);
    // The #883 fabricated-number risk: quota.severity: 'ok' over zero
    // measured events must still be disclosed as unmeasured, not presented
    // bare as a clean bill of health.
    expect(data.data.quota.severity).toBe('ok');
    expect(data.data.keys).toEqual([]);
  });

  it('reports measured: true (no unmeasuredReason) once api_usage_events has ever recorded a row, even if this window is empty', async () => {
    mockQuery.mockResolvedValueOnce([]); // window rows — empty this window
    mockQuery.mockResolvedValueOnce([]); // trailing-30-day counts — empty this period
    mockQuery.mockResolvedValueOnce({ rows: [{ has_ever_recorded: true }] }); // everRecordedResult

    const req = createMockRequest('GET', '/api/v1/developer/usage', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    const data = await res.json();

    expect(data.data.measured).toBe(true);
    expect(data.data.unmeasuredReason).toBeUndefined();
  });

  it('queries all-time existence with no time window (EXISTS, not a windowed COUNT)', async () => {
    mockQuery.mockResolvedValueOnce([usageRow]);
    mockQuery.mockResolvedValueOnce([{ key_label: 'integrator-a', requests: '1' }]);
    mockQuery.mockResolvedValueOnce({ rows: [{ has_ever_recorded: true }] });

    const req = createMockRequest('GET', '/api/v1/developer/usage', {
      headers: { 'x-dashboard-read': '1' },
    });
    await GET(req);

    const everRecordedCall = mockQuery.mock.calls[2] as [string, unknown[] | undefined];
    expect(everRecordedCall[0]).toMatch(/EXISTS\s*\(\s*SELECT 1 FROM skynet\.api_usage_events\s*\)/i);
    expect(everRecordedCall[0]).not.toMatch(/INTERVAL/i);
  });
});

describe('POST /api/v1/developer/usage (#670)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: inserts succeed, quota query finds no rows, resolve no-op.
    mockQuery.mockResolvedValue([]);
  });

  it('requires authentication', async () => {
    const res = await POST(
      createMockRequest('POST', '/api/v1/developer/usage', {
        body: { events: [{ keyLabel: 'a', endpoint: '/a', method: 'GET', statusCode: 200 }] },
      })
    );
    expect(res.status).toBe(401);
  });

  it('rejects an empty or malformed batch', async () => {
    const res = await POST(
      createAuthenticatedRequest('POST', '/api/v1/developer/usage', {
        body: { events: [] },
      })
    );
    expect(res.status).toBe(400);

    const res2 = await POST(
      createAuthenticatedRequest('POST', '/api/v1/developer/usage', {
        body: { nope: true },
      })
    );
    expect(res2.status).toBe(400);
  });

  it('rejects oversized batches', async () => {
    const events = Array.from({ length: 501 }, () => ({
      keyLabel: 'a',
      endpoint: '/a',
      method: 'GET',
      statusCode: 200,
    }));
    const res = await POST(
      createAuthenticatedRequest('POST', '/api/v1/developer/usage', {
        body: { events },
      })
    );
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.code).toBe('BATCH_TOO_LARGE');
  });

  it('inserts valid events and reports rejects', async () => {
    const res = await POST(
      createAuthenticatedRequest('POST', '/api/v1/developer/usage', {
        body: {
          events: [
            { keyLabel: 'integrator-a', endpoint: '/api/v1/nodes', method: 'GET', statusCode: 200, latencyMs: 120 },
            { keyLabel: 'integrator-a', endpoint: '/api/v1/peers', method: 'GET', statusCode: 500 },
            { keyLabel: 'bad key!', endpoint: '/api/v1/nodes', method: 'GET', statusCode: 200 },
          ],
        },
      })
    );
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.accepted).toBe(2);
    expect(data.data.rejected).toBe(1);

    // #969: both accepted events must be written in a single round trip
    // (one multi-row INSERT), not one query per event.
    const insertCalls = mockQuery.mock.calls.filter((c) =>
      String(c[0]).includes('INSERT INTO skynet.api_usage_events')
    );
    expect(insertCalls).toHaveLength(1);
    const insertCall = insertCalls[0];
    expect(String(insertCall[0])).toContain('($1, $2, $3, $4, $5, $6, $7), ($8, $9, $10, $11, $12, $13, $14)');
    expect(insertCall[1]).toEqual([
      expect.any(String),
      'integrator-a',
      '/api/v1/nodes',
      'GET',
      200,
      true,
      120,
      expect.any(String),
      'integrator-a',
      '/api/v1/peers',
      'GET',
      500,
      false,
      null,
    ]);
  });

  it('#969: a full 500-event batch costs exactly one INSERT round trip', async () => {
    const events = Array.from({ length: 500 }, (_, i) => ({
      keyLabel: 'integrator-a',
      endpoint: '/api/v1/nodes',
      method: 'GET',
      statusCode: 200,
      latencyMs: i,
    }));

    const res = await POST(
      createAuthenticatedRequest('POST', '/api/v1/developer/usage', { body: { events } })
    );
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.accepted).toBe(500);

    const insertCalls = mockQuery.mock.calls.filter((c) =>
      String(c[0]).includes('INSERT INTO skynet.api_usage_events')
    );
    expect(insertCalls).toHaveLength(1);
    // 500 rows * 7 columns = 3500 bound values in the single round trip.
    expect(insertCalls[0][1]).toHaveLength(3500);
  });

  it('upserts a quota alert when a key is over the warning ratio', async () => {
    process.env.API_USAGE_MONTHLY_QUOTA = '10';
    try {
      mockQuery.mockResolvedValueOnce(undefined); // insert
      mockQuery.mockResolvedValueOnce([{ key_label: 'integrator-a', requests: '9' }]); // 30d counts → 90%
      mockQuery.mockResolvedValueOnce(undefined); // alert upsert

      const res = await POST(
        createAuthenticatedRequest('POST', '/api/v1/developer/usage', {
          body: {
            events: [{ keyLabel: 'integrator-a', endpoint: '/a', method: 'GET', statusCode: 200 }],
          },
        })
      );
      expect(res.status).toBe(200);

      const upsert = mockQuery.mock.calls.find((c) =>
        String(c[0]).includes('INSERT INTO skynet.alerts')
      );
      expect(upsert).toBeDefined();
      expect(upsert![1][0]).toBe('warning');
      expect(upsert![1][3]).toBe('api-usage-quota');
    } finally {
      delete process.env.API_USAGE_MONTHLY_QUOTA;
    }
  });

  it('resolves the quota alert when every key is back under the warning ratio', async () => {
    mockQuery.mockResolvedValueOnce(undefined); // insert
    mockQuery.mockResolvedValueOnce([]); // 30d counts — no usage
    mockQuery.mockResolvedValueOnce(undefined); // alert resolve

    const res = await POST(
      createAuthenticatedRequest('POST', '/api/v1/developer/usage', {
        body: {
          events: [{ keyLabel: 'integrator-a', endpoint: '/a', method: 'GET', statusCode: 200 }],
        },
      })
    );
    expect(res.status).toBe(200);

    const resolve = mockQuery.mock.calls.find((c) =>
      String(c[0]).includes("SET status = 'resolved'")
    );
    expect(resolve).toBeDefined();
    expect(resolve![1]).toEqual(['api-usage-quota']);
  });

  it('reports 503 when the usage table does not exist yet', async () => {
    mockQuery.mockRejectedValueOnce(
      new Error('relation "skynet.api_usage_events" does not exist')
    );

    const res = await POST(
      createAuthenticatedRequest('POST', '/api/v1/developer/usage', {
        body: {
          events: [{ keyLabel: 'integrator-a', endpoint: '/a', method: 'GET', statusCode: 200 }],
        },
      })
    );
    const data = await res.json();

    expect(res.status).toBe(503);
    expect(data.data.storageReady).toBe(false);
    expect(data.data.accepted).toBe(0);
  });
});
