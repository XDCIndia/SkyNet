import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET as listAnnotations, POST as createAnnotation } from '@/app/api/v1/annotations/route';
import { createMockRequest, createAuthenticatedRequest, mockPgPool, mockQuery } from '@/lib/test-utils';

// #693: event annotations are world-readable chart markers but admin-only to create.

const VALID_BODY = {
  title: 'XDC v2.6.8 release',
  type: 'release',
  network: 'mainnet',
  occurredAt: '2026-07-01T00:00:00Z',
  description: 'Mandatory client release',
  source: 'manual',
};

const STORED_ROW = {
  id: 1,
  network: 'mainnet',
  annotation_type: 'release',
  title: 'XDC v2.6.8 release',
  description: 'Mandatory client release',
  occurred_at: '2026-07-01T00:00:00Z',
  source: 'manual',
  metadata: {},
  created_by: null,
  created_at: '2026-07-01T01:00:00Z',
};

function asNodeKey() {
  // authenticateRequest → skynet.api_keys lookup, then last_used_at touch
  mockPgPool.query
    .mockResolvedValueOnce({
      rows: [{ node_id: 'node-1', permissions: ['heartbeat', 'metrics'] }],
    })
    .mockResolvedValueOnce({ rows: [] });
}

describe('/api/v1/annotations (#693)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('GET lists annotations without auth (dashboard read)', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [STORED_ROW] });

    const res = await listAnnotations(createMockRequest('GET', '/api/v1/annotations'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data).toHaveLength(1);
  });

  it('GET applies network/type/from/to filters as bound parameters', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const res = await listAnnotations(
      createMockRequest(
        'GET',
        '/api/v1/annotations?network=testnet&type=incident&from=2026-07-01T00:00:00Z&to=2026-07-02T00:00:00Z'
      )
    );
    expect(res.status).toBe(200);

    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain('network = $1');
    expect(sql).toContain('annotation_type = $2');
    expect(sql).toContain('occurred_at >= $3');
    expect(sql).toContain('occurred_at <= $4');
    expect(params).toEqual([
      'testnet',
      'incident',
      '2026-07-01T00:00:00.000Z',
      '2026-07-02T00:00:00.000Z',
    ]);
  });

  it('GET rejects an unknown annotation type with 400', async () => {
    const res = await listAnnotations(
      createMockRequest('GET', '/api/v1/annotations?type=bogus')
    );
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('GET rejects malformed from/to timestamps with 400', async () => {
    const res = await listAnnotations(
      createMockRequest('GET', '/api/v1/annotations?from=not-a-date')
    );
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('GET returns 503 when migration 152 is not applied', async () => {
    mockQuery.mockRejectedValueOnce(
      Object.assign(new Error('relation does not exist'), { code: '42P01' })
    );

    const res = await listAnnotations(createMockRequest('GET', '/api/v1/annotations'));
    expect(res.status).toBe(503);
  });

  it('POST returns 401 without a token', async () => {
    const res = await createAnnotation(
      createMockRequest('POST', '/api/v1/annotations', { body: VALID_BODY })
    );
    expect(res.status).toBe(401);
  });

  it('POST returns 403 for a node-scoped key', async () => {
    asNodeKey();
    const res = await createAnnotation(
      createMockRequest('POST', '/api/v1/annotations', {
        headers: { Authorization: 'Bearer xdc_node_scoped_key' },
        body: VALID_BODY,
      })
    );
    expect(res.status).toBe(403);
  });

  it('POST creates an annotation for a master key', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [STORED_ROW] });

    const res = await createAnnotation(
      createAuthenticatedRequest('POST', '/api/v1/annotations', { body: VALID_BODY })
    );
    const body = await res.json();

    expect(res.status).toBe(201);
    expect(body.success).toBe(true);
    expect(body.data.id).toBe(1);

    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain('INSERT INTO skynet.event_annotations');
    expect(params[0]).toBe('mainnet');
    expect(params[1]).toBe('release');
    expect(params[2]).toBe('XDC v2.6.8 release');
    expect(params[4]).toBe('2026-07-01T00:00:00.000Z');
  });

  it('POST rejects invalid bodies with 400', async () => {
    const res = await createAnnotation(
      createAuthenticatedRequest('POST', '/api/v1/annotations', {
        body: { title: 'missing type and occurredAt' },
      })
    );
    expect(res.status).toBe(400);
  });

  it('POST returns 503 when migration 152 is not applied', async () => {
    mockQuery.mockRejectedValueOnce(
      Object.assign(new Error('relation does not exist'), { code: '42P01' })
    );

    const res = await createAnnotation(
      createAuthenticatedRequest('POST', '/api/v1/annotations', { body: VALID_BODY })
    );
    expect(res.status).toBe(503);
  });
});
