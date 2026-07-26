import { describe, it, expect, beforeEach, vi } from 'vitest';
import { POST } from '@/app/api/v1/shares/route';
import { DELETE } from '@/app/api/v1/shares/[token]/route';
import { createMockRequest, createAuthenticatedRequest, mockQuery } from '@/lib/test-utils';
import { generateShareToken } from '@/lib/share-links';

describe('POST /api/v1/shares', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects unauthenticated requests with 401', async () => {
    const req = createMockRequest('POST', '/api/v1/shares', { body: {} });
    const res = await POST(req);
    expect(res.status).toBe(401);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('creates a share link and returns the token + public path', async () => {
    mockQuery.mockResolvedValue({
      rows: [{
        token: 'x'.repeat(32),
        label: 'Mainnet fleet',
        created_at: '2026-07-26T04:00:00Z',
        expires_at: null,
      }],
    });

    const req = createAuthenticatedRequest('POST', '/api/v1/shares', {
      body: { label: 'Mainnet fleet' },
    });
    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.label).toBe('Mainnet fleet');
    expect(data.data.path).toBe(`/share/${data.data.token}`);
    // Insert is parameterised — the label never appears in the SQL text.
    const [text, params] = mockQuery.mock.calls[0];
    expect(text).toContain('INSERT INTO skynet.share_links');
    expect(text).not.toContain('Mainnet fleet');
    expect(params[1]).toBe('Mainnet fleet');
  });

  it('rejects an over-long label with 400', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/shares', {
      body: { label: 'x'.repeat(101) },
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects a non-numeric expiresInDays with 400', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/shares', {
      body: { expiresInDays: 'forever' },
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects invalid JSON with 400', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/shares', {});
    const res = await POST(req);
    expect(res.status).toBe(400);
  });
});

describe('DELETE /api/v1/shares/[token]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects unauthenticated requests with 401', async () => {
    const req = createMockRequest('DELETE', `/api/v1/shares/${generateShareToken()}`);
    const res = await DELETE(req, { params: Promise.resolve({ token: generateShareToken() }) });
    expect(res.status).toBe(401);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects a malformed token with 400 before any DB query', async () => {
    const req = createAuthenticatedRequest('DELETE', '/api/v1/shares/bad-token');
    const res = await DELETE(req, { params: Promise.resolve({ token: 'bad-token' }) });
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('revokes an existing link', async () => {
    const token = generateShareToken();
    mockQuery.mockResolvedValue({ rows: [{ token, revoked_at: '2026-07-26T04:00:00Z' }] });

    const req = createAuthenticatedRequest('DELETE', `/api/v1/shares/${token}`);
    const res = await DELETE(req, { params: Promise.resolve({ token }) });
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.token).toBe(token);
  });

  it('returns 404 for an unknown token', async () => {
    const token = generateShareToken();
    mockQuery
      .mockResolvedValueOnce({ rows: [] }) // UPDATE matched nothing
      .mockResolvedValueOnce({ rows: [] }); // SELECT found nothing

    const req = createAuthenticatedRequest('DELETE', `/api/v1/shares/${token}`);
    const res = await DELETE(req, { params: Promise.resolve({ token }) });
    expect(res.status).toBe(404);
  });

  it('is idempotent for an already-revoked link', async () => {
    const token = generateShareToken();
    mockQuery
      .mockResolvedValueOnce({ rows: [] })           // UPDATE matched nothing
      .mockResolvedValueOnce({ rows: [{ token }] }); // but the row exists

    const req = createAuthenticatedRequest('DELETE', `/api/v1/shares/${token}`);
    const res = await DELETE(req, { params: Promise.resolve({ token }) });
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.alreadyRevoked).toBe(true);
  });
});
