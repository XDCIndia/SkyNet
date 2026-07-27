/**
 * Integration tests for GET + PATCH /api/v1/alerts/active
 *
 * NOTE: PATCH requires a master API key since #520 (acknowledge/resolve
 * mutates alert state). GET remains anonymous (dashboard bell icon).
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

describe('GET /api/v1/alerts/active — anonymous read (dashboard bell icon)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // mockClear does not drain the mockResolvedValueOnce queue — reset the
    // implementation so queued one-shot values from earlier tests cannot
    // bleed into this one, then re-establish the base behaviour.
    mockPgClient.query.mockReset();
    mockPgClient.query.mockResolvedValue({ rows: [] });
    mockPgClient.release.mockClear();
  });

  // ------- anonymous read is intentional ------------------------------------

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

  it('uses a type-safe JOIN so UUID/integer mismatches do not 500 (#354)', async () => {
    mockGetActive([]);
    const req = createMockRequest('GET', '/api/v1/alerts/active');
    await GET(req);
    const firstCallArgs = mockPgClient.query.mock.calls[0];
    const sql = firstCallArgs[0] as string;
    expect(sql).toContain('LEFT JOIN skynet.alert_rules ar ON a.rule_id::text = ar.id::text');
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
    // Schema (#164) requires a UUID for nodeId.
    const uuid = '123e4567-e89b-42d3-a456-426614174000';
    const req = createMockRequest('GET', `/api/v1/alerts/active?nodeId=${uuid}`);
    const res = await GET(req);
    expect(res.status).toBe(200);
    const firstCallArgs = mockPgClient.query.mock.calls[0];
    // values: [status('active'), nodeId, limit]
    expect(firstCallArgs[1]).toContain(uuid);
  });

  it('numbers placeholders sequentially without gaps (#356)', async () => {
    mockGetActive([]);
    const uuid = '123e4567-e89b-42d3-a456-426614174000';
    const req = createMockRequest('GET', `/api/v1/alerts/active?nodeId=${uuid}&limit=20`);
    await GET(req);
    const [sql, params] = mockPgClient.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('a.status = $1');
    expect(sql).toContain('a.node_id = $2');
    expect(sql).toContain('LIMIT $3');
    expect(params).toEqual(['active', uuid, 20]);
  });

  it('rejects limit above the schema maximum of 100 (#164)', async () => {
    const req = createMockRequest('GET', '/api/v1/alerts/active?limit=999');
    const res = await GET(req);
    expect(res.status).toBe(400);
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

describe('PATCH /api/v1/alerts/active — master-key gated (#520)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // mockClear does not drain the mockResolvedValueOnce queue — reset the
    // implementation so queued one-shot values from earlier tests cannot
    // bleed into this one, then re-establish the base behaviour.
    mockPgClient.query.mockReset();
    mockPgClient.query.mockResolvedValue({ rows: [] });
    mockPgClient.release.mockClear();
  });

  // ------- auth gate --------------------------------------------------------

  it('returns 401 without any Authorization header', async () => {
    const req = createMockRequest('PATCH', '/api/v1/alerts/active', {
      body: { id: 1, action: 'acknowledge' },
    });
    const res = await PATCH(req);
    expect(res.status).toBe(401);
  });

  it('returns 401 with a bogus bearer token', async () => {
    const req = createMockRequest('PATCH', '/api/v1/alerts/active', {
      headers: { authorization: 'Bearer totally-invalid-key' },
      body: { id: 1, action: 'acknowledge' },
    });
    const res = await PATCH(req);
    expect(res.status).toBe(401);
  });

  it('returns 403 for a valid non-master (node-scoped) key', async () => {
    // Node-key DB lookup succeeds but lacks the '*' permission.
    const { mockPgPool } = await import('@/lib/test-utils');
    mockPgPool.query.mockResolvedValueOnce({
      rows: [{ node_id: 'node-abc', permissions: ['node:write'] }],
    });
    const req = createMockRequest('PATCH', '/api/v1/alerts/active', {
      headers: { authorization: 'Bearer xdc_node_scoped_key' },
      body: { id: 1, action: 'acknowledge' },
    });
    const res = await PATCH(req);
    expect(res.status).toBe(403);
  });

  // ------- input validation -------------------------------------------------

  it('returns 400 when id is missing', async () => {
    const req = createAuthenticatedRequest('PATCH', '/api/v1/alerts/active', {
      body: { action: 'acknowledge' },
    });
    const res = await PATCH(req);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.success).toBe(false);
  });

  it('returns 400 when action is missing', async () => {
    const req = createAuthenticatedRequest('PATCH', '/api/v1/alerts/active', {
      body: { id: 1 },
    });
    const res = await PATCH(req);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.success).toBe(false);
  });

  it('returns 400 when action is not acknowledge or resolve', async () => {
    const req = createAuthenticatedRequest('PATCH', '/api/v1/alerts/active', {
      body: { id: 1, action: 'delete' },
    });
    const res = await PATCH(req);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.success).toBe(false);
  });

  // ------- happy paths ------------------------------------------------------

  it('acknowledges an alert and returns 200 with updated row', async () => {
    const updatedRow = { ...alertRow, status: 'acknowledged', acknowledged_at: new Date().toISOString() };
    mockPgClient.query.mockResolvedValueOnce({ rows: [updatedRow] });

    const req = createAuthenticatedRequest('PATCH', '/api/v1/alerts/active', {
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

    const req = createAuthenticatedRequest('PATCH', '/api/v1/alerts/active', {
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

    const req = createAuthenticatedRequest('PATCH', '/api/v1/alerts/active', {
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
    const req = createAuthenticatedRequest('PATCH', '/api/v1/alerts/active', {
      body: { id: 1, action: 'acknowledge' },
    });
    await PATCH(req);
    expect(mockPgClient.release).toHaveBeenCalledOnce();
  });

  // ------- error handling ---------------------------------------------------

  it('returns 500 when the db UPDATE throws', async () => {
    mockPgClient.query.mockRejectedValueOnce(new Error('constraint violation'));

    const req = createAuthenticatedRequest('PATCH', '/api/v1/alerts/active', {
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
    const req = createAuthenticatedRequest('PATCH', '/api/v1/alerts/active', {
      body: { id: 1, action: 'resolve' },
    });
    await PATCH(req);
    expect(mockPgClient.release).toHaveBeenCalledOnce();
  });
});
