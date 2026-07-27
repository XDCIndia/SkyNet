/**
 * Tests for POST /api/v1/logs/ingest — Issue #700 (node log shipping).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { POST } from '@/app/api/v1/logs/ingest/route';
import { createAuthenticatedRequest, createMockRequest, mockQuery } from '@/lib/test-utils';

const NODE_ID = '550e8400-e29b-41d4-a716-446655440000';

function validBatch() {
  return {
    node_id: NODE_ID,
    timestamp: '2026-07-26T12:00:00Z',
    source: 'xdc.log',
    entries: [
      { ts: '2026-07-26T12:00:00Z', level: 'INFO', line: 'Imported new chain segment' },
      { ts: '2026-07-26T12:00:01Z', level: 'ERROR', line: 'Header broke chain ancestry' },
    ],
  };
}

describe('POST /api/v1/logs/ingest', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockResolvedValue({ rows: [] });
  });

  it('stores a valid batch and reports the accepted count', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/logs/ingest', { body: validBatch() });
    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.accepted).toBe(2);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const [text, params] = mockQuery.mock.calls[0]!;
    expect(text).toContain('INSERT INTO skynet.node_logs');
    expect(params).toContain(NODE_ID);
    expect(params).toContain('Header broke chain ancestry');
  });

  it('rejects unauthenticated requests', async () => {
    const req = createMockRequest('POST', '/api/v1/logs/ingest', { body: validBatch() });
    const res = await POST(req);
    expect(res.status).toBe(401);
  });

  it('returns 400 for invalid JSON', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/logs/ingest', {});
    const res = await POST(req);
    expect(res.status).toBe(400);
  });

  it('returns 400 for a non-UUID node_id', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/logs/ingest', {
      body: { ...validBatch(), node_id: 'my-node-001' },
    });
    const res = await POST(req);
    const data = await res.json();
    expect(res.status).toBe(400);
    expect(data.error).toBe('Validation failed');
  });

  it('returns 400 for an empty entries array', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/logs/ingest', {
      body: { ...validBatch(), entries: [] },
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
  });

  it('returns 503 when the node_logs table is missing', async () => {
    mockQuery.mockRejectedValue({ code: '42P01', message: 'relation "skynet.node_logs" does not exist' });
    const req = createAuthenticatedRequest('POST', '/api/v1/logs/ingest', { body: validBatch() });
    const res = await POST(req);
    const data = await res.json();
    expect(res.status).toBe(503);
    expect(data.code).toBe('LOG_STORAGE_UNAVAILABLE');
  });

  it('returns 400 UNKNOWN_NODE when the node has never registered', async () => {
    mockQuery.mockRejectedValue({ code: '23503', message: 'insert or update violates foreign key' });
    const req = createAuthenticatedRequest('POST', '/api/v1/logs/ingest', { body: validBatch() });
    const res = await POST(req);
    const data = await res.json();
    expect(res.status).toBe(400);
    expect(data.code).toBe('UNKNOWN_NODE');
  });
});
