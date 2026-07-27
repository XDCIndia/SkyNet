/**
 * Integration tests for POST /api/v1/issues/bulk
 *
 * Bulk update issue status to resolved, ignored, or open.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { POST } from '@/app/api/v1/issues/bulk/route';
import { createMockRequest, createAuthenticatedRequest, mockQuery } from '@/lib/test-utils';

describe('POST /api/v1/issues/bulk', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockReset();
    mockQuery.mockResolvedValue({ rows: [] });
  });

  it('returns 401 without an Authorization header', async () => {
    const req = createMockRequest('POST', '/api/v1/issues/bulk', {
      body: { ids: [1, 2], status: 'resolved' },
    });
    const res = await POST(req);
    expect(res.status).toBe(401);
  });

  it('returns 400 when ids is empty', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/issues/bulk', {
      body: { ids: [], status: 'resolved' },
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
  });

  it('returns 400 when status is not allowed', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/issues/bulk', {
      body: { ids: [1], status: 'deleted' },
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
  });

  it('returns 400 when an id is not numeric', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/issues/bulk', {
      body: { ids: ['abc'], status: 'resolved' },
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
  });

  it('returns 400 when bulk-resolving without a reason', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/issues/bulk', {
      body: { ids: [1, 2], status: 'resolved', resolvedBy: 'bob' },
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(JSON.stringify(body.details)).toContain('reason');
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('returns 400 when the reason is whitespace-only', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/issues/bulk', {
      body: { ids: [1], status: 'resolved', reason: '   ' },
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('bulk resolves issues, records resolved_by, and persists the required reason', async () => {
    mockQuery.mockResolvedValueOnce([
      { id: '1', status: 'resolved', resolved_at: new Date().toISOString(), resolved_by: 'bob', resolution_note: 'Restarted node, resynced from snapshot' },
      { id: '2', status: 'resolved', resolved_at: new Date().toISOString(), resolved_by: 'bob', resolution_note: 'Restarted node, resynced from snapshot' },
    ]);

    const req = createAuthenticatedRequest('POST', '/api/v1/issues/bulk', {
      body: { ids: [1, 2], status: 'resolved', resolvedBy: 'bob', reason: 'Restarted node, resynced from snapshot' },
    });
    const res = await POST(req);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.updated).toBe(2);
    expect(body.data.status).toBe('resolved');
    expect(body.data.issues[0].resolution_note).toBe('Restarted node, resynced from snapshot');

    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("status = $1");
    expect(sql).toContain("id = ANY($3::bigint[])");
    expect(sql).toContain("resolution_note = CASE WHEN $1 = 'resolved' THEN $4 ELSE NULL END");
    expect(params[0]).toBe('resolved');
    expect(params[1]).toBe('bob');
    expect(params[2]).toEqual(['1', '2']);
    expect(params[3]).toBe('Restarted node, resynced from snapshot');
  });

  it('bulk ignores issues and clears resolution metadata', async () => {
    mockQuery.mockResolvedValueOnce([
      { id: '3', status: 'ignored', resolved_at: null, resolved_by: null },
    ]);

    const req = createAuthenticatedRequest('POST', '/api/v1/issues/bulk', {
      body: { ids: ['3'], status: 'ignored' },
    });
    const res = await POST(req);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.data.updated).toBe(1);
    expect(body.data.status).toBe('ignored');

    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('status = $1');
    expect(params[0]).toBe('ignored');
    expect(sql).toContain("resolved_at = CASE WHEN $1 = 'resolved' THEN NOW() ELSE NULL END");
    expect(sql).toContain("resolution_note = CASE WHEN $1 = 'resolved' THEN $4 ELSE NULL END");
    expect(params[3]).toBeNull();
  });

  it('bulk reactivates issues to open', async () => {
    mockQuery.mockResolvedValueOnce([
      { id: '4', status: 'open', resolved_at: null, resolved_by: null },
    ]);

    const req = createAuthenticatedRequest('POST', '/api/v1/issues/bulk', {
      body: { ids: [4], status: 'open' },
    });
    const res = await POST(req);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.data.updated).toBe(1);
    expect(body.data.status).toBe('open');
  });
});
