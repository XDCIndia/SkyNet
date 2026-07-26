/**
 * Integration tests for GET/POST/DELETE /api/v1/alerts/silences (Issue #496)
 *
 * All three verbs require a valid bearer token (same posture as
 * /alerts/rules, #186): silence CRUD is observability-affecting — unauth
 * creation mutes the alerts that would report an attack.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET, POST, DELETE } from '@/app/api/v1/alerts/silences/route';
import {
  createMockRequest,
  createAuthenticatedRequest,
  mockQuery,
} from '@/lib/test-utils';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const URL = 'http://localhost/api/v1/alerts/silences';

const validBody = {
  matchers: [
    { name: 'node_id', value: '^devnet-', is_regex: true },
    { name: 'type', value: 'peer_drop' },
  ],
  ends_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  reason: 'devnet fleet upgrade',
  created_by: 'ops-test',
};

const dbSilence = {
  id: 7,
  matchers: validBody.matchers,
  starts_at: new Date(Date.now() - 60 * 1000).toISOString(),
  ends_at: validBody.ends_at,
  reason: validBody.reason,
  created_by: validBody.created_by,
  created_at: new Date().toISOString(),
};

beforeEach(() => {
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// GET /api/v1/alerts/silences
// ---------------------------------------------------------------------------

describe('GET /api/v1/alerts/silences', () => {
  it('returns 401 without an Authorization header', async () => {
    const res = await GET(createMockRequest('GET', URL), {} as never);
    expect(res.status).toBe(401);
  });

  it('returns 401 with a bogus bearer token', async () => {
    const res = await GET(
      createAuthenticatedRequest('GET', URL, { apiKey: 'wrong-key' }),
      {} as never
    );
    expect(res.status).toBe(401);
  });

  it('lists silences with a computed active flag when authenticated', async () => {
    // queryAll resolves to the rows array (not a QueryResult)
    mockQuery.mockResolvedValueOnce([dbSilence]);

    const res = await GET(createAuthenticatedRequest('GET', URL), {} as never);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data).toHaveLength(1);
    expect(body.data[0].id).toBe(7);
    expect(body.data[0].active).toBe(true); // starts in past, ends in future
  });

  it('marks expired silences as inactive', async () => {
    mockQuery.mockResolvedValueOnce([
      { ...dbSilence, ends_at: new Date(Date.now() - 60 * 1000).toISOString() },
    ]);

    const res = await GET(createAuthenticatedRequest('GET', URL), {} as never);
    const body = await res.json();
    expect(body.data[0].active).toBe(false);
  });

  it('applies the active=true filter server-side', async () => {
    mockQuery.mockResolvedValueOnce([]);

    const res = await GET(
      createAuthenticatedRequest('GET', `${URL}?active=true`),
      {} as never
    );
    expect(res.status).toBe(200);
    expect(mockQuery).toHaveBeenCalledWith(
      expect.stringContaining('WHERE starts_at <= NOW() AND ends_at > NOW()')
    );
  });
});

// ---------------------------------------------------------------------------
// POST /api/v1/alerts/silences
// ---------------------------------------------------------------------------

describe('POST /api/v1/alerts/silences', () => {
  it('returns 401 without an Authorization header', async () => {
    const res = await POST(createMockRequest('POST', URL, { body: validBody }), {} as never);
    expect(res.status).toBe(401);
  });

  it('creates a silence with a valid body when authenticated (201)', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [dbSilence] });

    const res = await POST(
      createAuthenticatedRequest('POST', URL, { body: validBody }),
      {} as never
    );
    expect(res.status).toBe(201);

    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.id).toBe(7);

    // matchers are stored as JSON, never string-interpolated into SQL;
    // zod applies the is_regex default on parse
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain('INSERT INTO skynet.alert_silences');
    expect(JSON.parse(params[0])).toEqual([
      { name: 'node_id', value: '^devnet-', is_regex: true },
      { name: 'type', value: 'peer_drop', is_regex: false },
    ]);
    expect(params[3]).toBe(validBody.reason);
    expect(params[4]).toBe(validBody.created_by);
  });

  it('rejects an invalid regex matcher with 400', async () => {
    const res = await POST(
      createAuthenticatedRequest('POST', URL, {
        body: {
          ...validBody,
          matchers: [{ name: 'node_id', value: '([unclosed', is_regex: true }],
        },
      }),
      {} as never
    );
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects ends_at in the past relative to starts_at', async () => {
    const res = await POST(
      createAuthenticatedRequest('POST', URL, {
        body: {
          ...validBody,
          starts_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          ends_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
        },
      }),
      {} as never
    );
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects an empty matcher list', async () => {
    const res = await POST(
      createAuthenticatedRequest('POST', URL, { body: { ...validBody, matchers: [] } }),
      {} as never
    );
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects an unknown matcher label name', async () => {
    const res = await POST(
      createAuthenticatedRequest('POST', URL, {
        body: { ...validBody, matchers: [{ name: 'datacenter', value: 'us-east' }] },
      }),
      {} as never
    );
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// DELETE /api/v1/alerts/silences
// ---------------------------------------------------------------------------

describe('DELETE /api/v1/alerts/silences', () => {
  it('returns 401 without an Authorization header', async () => {
    const res = await DELETE(createMockRequest('DELETE', `${URL}?id=7`), {} as never);
    expect(res.status).toBe(401);
  });

  it('returns 400 without a numeric id', async () => {
    const res = await DELETE(createAuthenticatedRequest('DELETE', URL), {} as never);
    expect(res.status).toBe(400);

    const res2 = await DELETE(
      createAuthenticatedRequest('DELETE', `${URL}?id=abc`),
      {} as never
    );
    expect(res2.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('deletes an existing silence when authenticated', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 7 }] });

    const res = await DELETE(
      createAuthenticatedRequest('DELETE', `${URL}?id=7`),
      {} as never
    );
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.success).toBe(true);
    expect(mockQuery).toHaveBeenCalledWith(
      expect.stringContaining('DELETE FROM skynet.alert_silences'),
      ['7']
    );
  });

  it('returns 404 when the silence does not exist', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const res = await DELETE(
      createAuthenticatedRequest('DELETE', `${URL}?id=999`),
      {} as never
    );
    expect(res.status).toBe(404);
  });
});
