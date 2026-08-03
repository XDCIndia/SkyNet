import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET, POST } from '@/app/api/v1/network/rpc-capacity/route';
import { createMockRequest, createAuthenticatedRequest, mockQuery } from '@/lib/test-utils';

const meterRow = {
  consumer: 'integrator-a',
  method: 'eth_getLogs',
  cu: 20,
  ok: true,
  latency_ms: 250,
  endpoint_url: 'https://rpc.xdc.org',
  ts: new Date(),
};

describe('GET /api/v1/network/rpc-capacity (#704)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns consumer attribution, method CU totals and burn rate', async () => {
    mockQuery.mockResolvedValueOnce([
      meterRow,
      { ...meterRow, consumer: 'integrator-b', method: 'eth_blockNumber', cu: 1, latency_ms: 80 },
    ]);

    const req = createMockRequest('GET', '/api/v1/network/rpc-capacity', {
      headers: { 'x-dashboard-read': '1' },
    });

    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.window).toBe('24h');
    expect(data.data.storageReady).toBe(true);
    expect(data.data.cuWeights.eth_getLogs).toBe(20);

    expect(data.data.consumers[0].consumer).toBe('integrator-a');
    expect(data.data.consumers[0].totalCu).toBe(20);
    expect(data.data.consumers[1].consumer).toBe('integrator-b');

    expect(data.data.methods[0].method).toBe('eth_getLogs');
    expect(data.data.burnRate.severity).toBe('ok');
    expect(data.data.burnRate.totalCu).toBe(21);
  });

  it('rejects an invalid window', async () => {
    const req = createMockRequest('GET', '/api/v1/network/rpc-capacity?window=5m', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    expect(res.status).toBe(400);
  });

  it('rejects an invalid consumer filter', async () => {
    const req = createMockRequest('GET', '/api/v1/network/rpc-capacity?consumer=bad%20consumer!', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    expect(res.status).toBe(400);
  });

  it('rejects an invalid API key when one is presented', async () => {
    const res = await GET(
      createAuthenticatedRequest('GET', '/api/v1/network/rpc-capacity', {
        apiKey: 'wrong_key',
      })
    );
    expect(res.status).toBe(401);
  });

  it('degrades gracefully when the meter table does not exist yet', async () => {
    mockQuery.mockRejectedValueOnce(
      new Error('relation "skynet.rpc_meter_events" does not exist')
    );

    const req = createMockRequest('GET', '/api/v1/network/rpc-capacity', {
      headers: { 'x-dashboard-read': '1' },
    });

    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.storageReady).toBe(false);
    expect(data.data.consumers).toEqual([]);
  });
});

describe('POST /api/v1/network/rpc-capacity (#704)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: inserts succeed, burn-rate query finds no rows, resolve no-op.
    mockQuery.mockResolvedValue([]);
  });

  it('requires authentication', async () => {
    const res = await POST(
      createMockRequest('POST', '/api/v1/network/rpc-capacity', {
        body: { events: [{ consumer: 'a', method: 'eth_call' }] },
      })
    );
    expect(res.status).toBe(401);
  });

  it('rejects an empty or malformed batch', async () => {
    const res = await POST(
      createAuthenticatedRequest('POST', '/api/v1/network/rpc-capacity', {
        body: { events: [] },
      })
    );
    expect(res.status).toBe(400);

    const res2 = await POST(
      createAuthenticatedRequest('POST', '/api/v1/network/rpc-capacity', {
        body: { nope: true },
      })
    );
    expect(res2.status).toBe(400);
  });

  it('rejects oversized batches', async () => {
    const events = Array.from({ length: 501 }, () => ({ consumer: 'a', method: 'eth_call' }));
    const res = await POST(
      createAuthenticatedRequest('POST', '/api/v1/network/rpc-capacity', {
        body: { events },
      })
    );
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.code).toBe('BATCH_TOO_LARGE');
  });

  it('inserts valid events with server-side CU and reports rejects', async () => {
    const res = await POST(
      createAuthenticatedRequest('POST', '/api/v1/network/rpc-capacity', {
        body: {
          events: [
            { consumer: 'integrator-a', method: 'eth_getLogs', latencyMs: 250 },
            { consumer: 'integrator-a', method: 'debug_traceTransaction', ok: false },
            { consumer: 'bad consumer!', method: 'eth_call' },
          ],
        },
      })
    );
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.accepted).toBe(2);
    expect(data.data.rejected).toBe(1);

    // #969: both accepted events must be written in a single round trip
    // (one multi-row INSERT), not one query per event. First row:
    // eth_getLogs must be charged 20 CU server-side; second row:
    // debug_traceTransaction falls back to the debug_ namespace default (50 CU).
    const insertCalls = mockQuery.mock.calls.filter((c) =>
      String(c[0]).includes('INSERT INTO skynet.rpc_meter_events')
    );
    expect(insertCalls).toHaveLength(1);
    const insertCall = insertCalls[0];
    expect(String(insertCall[0])).toContain('($1, $2, $3, $4, $5, $6, $7), ($8, $9, $10, $11, $12, $13, $14)');
    expect(insertCall[1]).toEqual([
      expect.any(Date),
      'integrator-a',
      'eth_getLogs',
      20,
      true,
      250,
      null,
      expect.any(Date),
      'integrator-a',
      'debug_traceTransaction',
      50,
      false,
      null,
      null,
    ]);
  });

  it('#969: a full 500-event batch costs exactly one INSERT round trip', async () => {
    const events = Array.from({ length: 500 }, () => ({
      consumer: 'integrator-a',
      method: 'eth_blockNumber',
    }));

    const res = await POST(
      createAuthenticatedRequest('POST', '/api/v1/network/rpc-capacity', { body: { events } })
    );
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.accepted).toBe(500);

    const insertCalls = mockQuery.mock.calls.filter((c) =>
      String(c[0]).includes('INSERT INTO skynet.rpc_meter_events')
    );
    expect(insertCalls).toHaveLength(1);
    // 500 rows * 7 columns = 3500 bound values in the single round trip.
    expect(insertCalls[0][1]).toHaveLength(3500);
  });

  it('upserts a burn-rate alert when the 1h rate is over budget', async () => {
    process.env.RPC_CU_BUDGET_PER_HOUR = '10';
    try {
      // 1 insert; then burn-rate select returns 20 CU in the window → 2x budget.
      mockQuery.mockResolvedValueOnce(undefined); // insert
      mockQuery.mockResolvedValueOnce([
        { ...meterRow, cu: 20, ts: new Date() },
      ]); // burn-rate window select
      mockQuery.mockResolvedValueOnce(undefined); // alert upsert

      const res = await POST(
        createAuthenticatedRequest('POST', '/api/v1/network/rpc-capacity', {
          body: { events: [{ consumer: 'integrator-a', method: 'eth_getLogs' }] },
        })
      );
      expect(res.status).toBe(200);

      const upsert = mockQuery.mock.calls.find((c) =>
        String(c[0]).includes('INSERT INTO skynet.alerts')
      );
      expect(upsert).toBeDefined();
      expect(upsert![1][0]).toBe('critical');
      expect(upsert![1][3]).toBe('rpc-capacity-burn-rate');
    } finally {
      delete process.env.RPC_CU_BUDGET_PER_HOUR;
    }
  });

  it('resolves the burn-rate alert when the rate is back under budget', async () => {
    mockQuery.mockResolvedValueOnce(undefined); // insert
    mockQuery.mockResolvedValueOnce([]); // burn-rate window select — no usage
    mockQuery.mockResolvedValueOnce(undefined); // alert resolve

    const res = await POST(
      createAuthenticatedRequest('POST', '/api/v1/network/rpc-capacity', {
        body: { events: [{ consumer: 'integrator-a', method: 'eth_blockNumber' }] },
      })
    );
    expect(res.status).toBe(200);

    const resolve = mockQuery.mock.calls.find((c) =>
      String(c[0]).includes("SET status = 'resolved'")
    );
    expect(resolve).toBeDefined();
    expect(resolve![1]).toEqual(['rpc-capacity-burn-rate']);
  });
});
