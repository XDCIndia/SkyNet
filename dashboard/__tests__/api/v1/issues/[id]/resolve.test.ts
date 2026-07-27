/**
 * Integration tests for POST /api/v1/issues/[id]/resolve
 *
 * Marks a single issue as resolved and records an optional resolver.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { POST } from '@/app/api/v1/issues/[id]/resolve/route';
import { createMockRequest, createAuthenticatedRequest, mockQuery } from '@/lib/test-utils';

function createContext(id: string) {
  return { params: Promise.resolve({ id }) } as { params: Promise<{ id: string }> };
}

describe('POST /api/v1/issues/[id]/resolve', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockReset();
    mockQuery.mockResolvedValue({ rows: [] });
  });

  it('returns 401 without an Authorization header', async () => {
    const req = createMockRequest('POST', '/api/v1/issues/1/resolve');
    const res = await POST(req, createContext('1'));
    expect(res.status).toBe(401);
  });

  it('returns 401 with an invalid bearer token', async () => {
    const req = createMockRequest('POST', '/api/v1/issues/1/resolve', {
      headers: { authorization: 'Bearer invalid-token' },
    });
    const res = await POST(req, createContext('1'));
    expect(res.status).toBe(401);
  });

  it('returns 404 when the issue does not exist', async () => {
    mockQuery.mockResolvedValueOnce([]);

    const req = createAuthenticatedRequest('POST', '/api/v1/issues/999/resolve');
    const res = await POST(req, createContext('999'));
    expect(res.status).toBe(404);
  });

  it('returns 409 when the issue is already resolved', async () => {
    mockQuery.mockResolvedValueOnce([
      { id: '1', status: 'resolved', title: 't', node_name: 'n' },
    ]);

    const req = createAuthenticatedRequest('POST', '/api/v1/issues/1/resolve');
    const res = await POST(req, createContext('1'));
    expect(res.status).toBe(409);
  });

  it('resolves an issue without a resolver', async () => {
    mockQuery
      .mockResolvedValueOnce([
        { id: '1', status: 'open', title: 'Sync stall', node_name: 'n1' },
      ])
      .mockResolvedValueOnce([
        { id: '1', status: 'resolved', resolved_at: new Date().toISOString(), resolved_by: null, last_seen: new Date().toISOString() },
      ]);

    const req = createAuthenticatedRequest('POST', '/api/v1/issues/1/resolve');
    const res = await POST(req, createContext('1'));
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.status).toBe('resolved');
    expect(body.data.resolvedBy).toBeNull();

    const [, updateParams] = mockQuery.mock.calls[1] as [string, unknown[]];
    expect(updateParams).toContain(null);
  });

  it('records resolved_by when provided in the body', async () => {
    mockQuery
      .mockResolvedValueOnce([
        { id: '2', status: 'open', title: 'Peer drop', node_name: 'n2' },
      ])
      .mockResolvedValueOnce([
        { id: '2', status: 'resolved', resolved_at: new Date().toISOString(), resolved_by: 'alice', last_seen: new Date().toISOString() },
      ]);

    const req = createAuthenticatedRequest('POST', '/api/v1/issues/2/resolve', {
      body: { resolvedBy: 'alice' },
    });
    const res = await POST(req, createContext('2'));
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.data.resolvedBy).toBe('alice');

    const [, updateParams] = mockQuery.mock.calls[1] as [string, unknown[]];
    expect(updateParams).toContain('alice');
  });
});
