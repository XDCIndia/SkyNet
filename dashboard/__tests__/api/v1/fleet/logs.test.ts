/**
 * Tests for GET /api/v1/fleet/logs — Issue #700 (centralized fleet log search).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/fleet/logs/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

const NODE_ID = '550e8400-e29b-41d4-a716-446655440000';

describe('GET /api/v1/fleet/logs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockResolvedValue([]);
  });

  it('returns an empty result set without auth (dashboard read)', async () => {
    const req = createMockRequest('GET', '/api/v1/fleet/logs');
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.available).toBe(true);
    expect(data.data.logs).toEqual([]);
    expect(data.data.nextBefore).toBeNull();
  });

  it('passes search filters through to the query', async () => {
    const req = createMockRequest(
      'GET',
      `/api/v1/fleet/logs?q=ancestor&level=ERROR&nodeId=${NODE_ID}&limit=10`
    );
    const res = await GET(req);
    expect(res.status).toBe(200);

    const [text, params] = mockQuery.mock.calls[0]!;
    expect(text).toContain('l.level = $2');
    expect(params).toEqual(['%ancestor%', 'ERROR', NODE_ID, 11]);
  });

  it('maps DB rows to the response shape', async () => {
    mockQuery.mockResolvedValue([
      {
        id: 7,
        node_id: NODE_ID,
        node_name: 'mn-01',
        level: 'WARN',
        log_line: 'Synchronisation failed',
        source: 'xdc.log',
        logged_at: '2026-07-26T12:00:00.000Z',
        collected_at: '2026-07-26T12:00:05.000Z',
      },
    ]);
    const req = createMockRequest('GET', '/api/v1/fleet/logs');
    const res = await GET(req);
    const data = await res.json();

    expect(data.data.logs).toEqual([
      {
        id: '7',
        nodeId: NODE_ID,
        nodeName: 'mn-01',
        level: 'WARN',
        line: 'Synchronisation failed',
        source: 'xdc.log',
        loggedAt: '2026-07-26T12:00:00.000Z',
        collectedAt: '2026-07-26T12:00:05.000Z',
      },
    ]);
  });

  it('returns 400 for an invalid level', async () => {
    const res = await GET(createMockRequest('GET', '/api/v1/fleet/logs?level=VERBOSE'));
    expect(res.status).toBe(400);
  });

  it('returns 400 for a non-UUID nodeId', async () => {
    const res = await GET(createMockRequest('GET', '/api/v1/fleet/logs?nodeId=nope'));
    expect(res.status).toBe(400);
  });

  it('returns 400 for a malformed before cursor', async () => {
    const res = await GET(createMockRequest('GET', '/api/v1/fleet/logs?before=garbage'));
    expect(res.status).toBe(400);
  });

  it('returns 400 for a limit above the cap', async () => {
    const res = await GET(createMockRequest('GET', '/api/v1/fleet/logs?limit=9999'));
    expect(res.status).toBe(400);
  });

  it('degrades to available:false when the table is missing', async () => {
    mockQuery.mockRejectedValue({ code: '42P01', message: 'does not exist' });
    const req = createMockRequest('GET', '/api/v1/fleet/logs');
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.available).toBe(false);
    expect(data.data.logs).toEqual([]);
  });
});
