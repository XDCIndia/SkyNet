/**
 * Integration tests for GET + PATCH /api/v1/alerts/active
 *
 * NOTE: Neither verb currently calls authenticateRequest — this route is
 * UNAUTHENTICATED.  Tests document that current behaviour and carry a
 * placeholder asking for a security review.  See issue #165.
 *
 * The route bypasses @/lib/db and allocates its own `new Pool()` at module
 * load; that Pool is intercepted by the `vi.mock('pg', …)` in lib/test-utils.
 * We reach the underlying client via the exported mockPgClient / mockPgPool
 * helpers.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET, PATCH } from '@/app/api/v1/alerts/active/route';
import {
  createMockRequest,
  createAuthenticatedRequest,
  mockPgClient,
} from '@/lib/test-utils';

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const alertRow = {
  id: 1,
  rule_id: 10,
  node_id: 'node-abc',
  status: 'active',
  severity: 'critical',
  triggered_at: new Date('2025-01-01T00:00:00Z').toISOString(),
  acknowledged_at: null,
  resolved_at: null,
  rule_name: 'Block lag > 10',
  rule_type: 'block_lag',
};

// ---------------------------------------------------------------------------
// Helper: reset the pg client mock between tests
// ---------------------------------------------------------------------------

function mockGetActive(rows: object[] = [alertRow], activeCount = 1) {
  mockPgClient.query
    // first call  → main SELECT (with rule join)
    .mockResolvedValueOnce({ rows })
    // second call → COUNT query
    .mockResolvedValueOnce({ rows: [{ total: String(activeCount) }] });
}

// ===========================================================================
// GET /api/v1/alerts/active
// ===========================================================================

describe('GET /api/v1/alerts/active — currently UNAUTHENTICATED (#165)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPgClient.release.mockClear();
  });

  it.todo('should require auth — see security review (#165)');

  // ------- current behaviour: no auth needed --------------------------------

  it('returns 200 without any Authorization header (documents current behaviour)', async () => {
    mockGetActive();
    const req = createMockRequest('GET', '/api/v1/alerts/active');
    const res = await GET(req);
    expect(res.status).toBe(200);
  });

  it('returns 200 even with a bogus bearer token (no auth enforced)', async () => {
    mockGetActive();
    const req = createMockRequest('GET', '/api/v1/alerts/active', {
      headers: { authorization: 'Bearer totally-invalid-key' },
    });
    const res = await GET(req);
    expect(res.status).toBe(200);
  });

  // ------- happy-path response shape ----------------------------------------

  it('returns success:true, data array and meta fields', async () => {
    mockGetActive([alertRow], 3);
    const req = createMockRequest('GET', '/api/v1/alerts/active');
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.data).toHaveLength(1);
    expect(body.meta).toMatchObject({ activeCount: 3, returned: 1 });
  });

  it('returns alert rows that include rule_name and rule_type from the JOIN', async () => {
    mockGetActive([alertRow]);
    const req = createMockRequest('GET', '/api/v1/alerts/active');
    const res = await GET(req);
    const body = await res.json();
    expect(body.data[0]).toMatchObject({
      id: 1,
      node_id: 'node-abc',
      status: 'active',
      rule_name: 'Block lag > 10',
      rule_type: 'block_lag',
    });
  });

  it('releases the db client when the query succeeds', async () => {
    mockGetActive();
    const req = createMockRequest('GET', '/api/v1/alerts/active');
    await GET(req);
    expect(mockPgClient.release).toHaveBeenCalledOnce();
  });

  // ------- query-string filters ---------------------------------------------

  it('passes status=all and skips the status WHERE clause', async () => {
    mockGetActive([]);
    const req = createMockRequest('GET', '/api/v1/alerts/active?status=all');
    const res = await GET(req);
    expect(res.status).toBe(200);
    // The first query should NOT include the status value as a bound parameter
    const firstCallArgs = mockPgClient.query.mock.calls[0];
    // When status=all, values passed are only [limit]; the query text has no $1 for status
    expect(firstCallArgs[1]).toHaveLength(1); // only limit
  });

  it('passes nodeId as a bound parameter when provided', async () => {
    mockGetActive([]);
    const req = createMockRequest('GET', '/api/v1/alerts/active?nodeId=my-node');
    const res = await GET(req);
    expect(res.status).toBe(200);
    const firstCallArgs = mockPgClient.query.mock.calls[0];
    // values: [status('active'), nodeId, limit]
    expect(firstCallArgs[1]).toContain('my-node');
  });

  it('caps limit at 100 regardless of query param', async () => {
    mockGetActive([]);
    const req = createMockRequest('GET', '/api/v1/alerts/active?limit=999');
    const res = await GET(req);
    expect(res.status).toBe(200);
    const firstCallArgs = mockPgClient.query.mock.calls[0];
    // Last element in the bound values array is always the capped limit
    const limitValue = firstCallArgs[1][firstCallArgs[1].length - 1];
    expect(limitValue).toBe(100);
  });

  it('returns an empty data array and activeCount=0 when there are no alerts', async () => {
    mockGetActive([], 0);
    const req = createMockRequest('GET', '/api/v1/alerts/active');
    const res = await GET(req);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data).toHaveLength(0);
    expect(body.meta.activeCount).toBe(0);
    expect(body.meta.returned).toBe(0);
  });

  // ------- error handling ---------------------------------------------------

  it('returns 500 when the db query throws', async () => {
    mockPgClient.query.mockRejectedValueOnce(new Error('DB connection lost'));
    const req = createMockRequest('GET', '/api/v1/alerts/active');
    const res = await GET(req);
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/DB connection lost/);
  });

  it('releases the db client even when the query throws', async () => {
    mockPgClient.query.mockRejectedValueOnce(new Error('boom'));
    const req = createMockRequest('GET', '/api/v1/alerts/active');
    await GET(req);
    expect(mockPgClient.release).toHaveBeenCalledOnce();
  });
});

// ===========================================================================
// PATCH /api/v1/alerts/active
// ===========================================================================

describe('PATCH /api/v1/alerts/active — currently UNAUTHENTICATED (#165)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPgClient.release.mockClear();
  });

  it.todo('should require auth — see security review (#165)');

  // ------- current behaviour: no auth needed --------------------------------

  it('returns non-401 without any Authorization header (documents current behaviour)', async () => {
    // The route processes the request regardless of auth — it will return 400
    // for missing body rather than 401.
    const req = createMockRequest('PATCH', '/api/v1/alerts/active', {
      body: { id: 1, action: 'acknowledge' },
    });
    mockPgClient.query.mockResolvedValueOnce({
      rows: [{ ...alertRow, status: 'acknowledged' }],
    });
    const res = await PATCH(req);
    expect(res.status).not.toBe(401);
  });

  // ------- input validation -------------------------------------------------

  it('returns 400 when id is missing', async () => {
    const req = createMockRequest('PATCH', '/api/v1/alerts/active', {
      body: { action: 'acknowledge' },
    });
    const res = await PATCH(req);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/id and action required/i);
  });

  it('returns 400 when action is missing', async () => {
    const req = createMockRequest('PATCH', '/api/v1/alerts/active', {
      body: { id: 1 },
    });
    const res = await PATCH(req);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/id and action required/i);
  });

  it('returns 400 when action is not acknowledge or resolve', async () => {
    const req = createMockRequest('PATCH', '/api/v1/alerts/active', {
      body: { id: 1, action: 'delete' },
    });
    const res = await PATCH(req);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/action must be acknowledge or resolve/i);
  });

  // ------- happy paths ------------------------------------------------------

  it('acknowledges an alert and returns 200 with updated row', async () => {
    const updatedRow = { ...alertRow, status: 'acknowledged', acknowledged_at: new Date().toISOString() };
    mockPgClient.query.mockResolvedValueOnce({ rows: [updatedRow] });

    const req = createMockRequest('PATCH', '/api/v1/alerts/active', {
      body: { id: 1, action: 'acknowledge' },
    });
    const res = await PATCH(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data).toMatchObject({ id: 1, status: 'acknowledged' });
  });

  it('resolves an alert and returns 200 with updated row', async () => {
    const updatedRow = { ...alertRow, status: 'resolved', resolved_at: new Date().toISOString() };
    mockPgClient.query.mockResolvedValueOnce({ rows: [updatedRow] });

    const req = createMockRequest('PATCH', '/api/v1/alerts/active', {
      body: { id: 1, action: 'resolve' },
    });
    const res = await PATCH(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data).toMatchObject({ id: 1, status: 'resolved' });
  });

  it('returns 404 when the alert is not found or already in target state', async () => {
    mockPgClient.query.mockResolvedValueOnce({ rows: [] }); // UPDATE RETURNING returns nothing

    const req = createMockRequest('PATCH', '/api/v1/alerts/active', {
      body: { id: 9999, action: 'acknowledge' },
    });
    const res = await PATCH(req);
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/not found or already in target state/i);
  });

  it('releases the db client after a successful PATCH', async () => {
    mockPgClient.query.mockResolvedValueOnce({ rows: [{ ...alertRow, status: 'acknowledged' }] });
    const req = createMockRequest('PATCH', '/api/v1/alerts/active', {
      body: { id: 1, action: 'acknowledge' },
    });
    await PATCH(req);
    expect(mockPgClient.release).toHaveBeenCalledOnce();
  });

  // ------- error handling ---------------------------------------------------

  it('returns 500 when the db UPDATE throws', async () => {
    mockPgClient.query.mockRejectedValueOnce(new Error('constraint violation'));

    const req = createMockRequest('PATCH', '/api/v1/alerts/active', {
      body: { id: 1, action: 'resolve' },
    });
    const res = await PATCH(req);
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/constraint violation/);
  });

  it('releases the db client even when the UPDATE throws', async () => {
    mockPgClient.query.mockRejectedValueOnce(new Error('network error'));
    const req = createMockRequest('PATCH', '/api/v1/alerts/active', {
      body: { id: 1, action: 'resolve' },
    });
    await PATCH(req);
    expect(mockPgClient.release).toHaveBeenCalledOnce();
  });
});
