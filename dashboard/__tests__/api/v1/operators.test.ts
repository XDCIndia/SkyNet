/**
 * Tests for issue #646 — operator registry + attribution API routes.
 *
 *   GET/POST /api/v1/operators               — operator registry
 *   GET/POST/DELETE /api/v1/operators/attributions — manual attributions
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET as listOperators, POST as registerOperator } from '@/app/api/v1/operators/route';
import {
  GET as listAttributions,
  POST as storeAttribution,
  DELETE as removeAttribution,
} from '@/app/api/v1/operators/attributions/route';
import { createMockRequest, createAuthenticatedRequest, mockQuery } from '@/lib/test-utils';

const DASHBOARD_READ = { headers: { 'x-dashboard-read': '1' } };

beforeEach(() => {
  vi.clearAllMocks();
});

describe('GET /api/v1/operators (#646)', () => {
  it('lists operators with attributed node counts', async () => {
    mockQuery
      .mockResolvedValueOnce({ reg: 'skynet.operators' }) // registry probe
      .mockResolvedValueOnce([
        {
          id: 1,
          slug: 'acme',
          name: 'ACME Hosting',
          website: 'https://acme.example',
          contact: null,
          verified: true,
          created_at: '2026-07-01T00:00:00Z',
          updated_at: '2026-07-01T00:00:00Z',
          node_count: '4',
        },
      ]);

    const res = await listOperators(createMockRequest('GET', '/api/v1/operators', DASHBOARD_READ));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.persisted).toBe(true);
    expect(data.data.operators).toHaveLength(1);
    expect(data.data.operators[0]).toMatchObject({
      slug: 'acme',
      name: 'ACME Hosting',
      verified: true,
      nodeCount: 4,
    });
  });

  it('degrades with persisted:false when migration 160 is missing', async () => {
    mockQuery.mockResolvedValueOnce({ reg: null }); // registry probe

    const res = await listOperators(createMockRequest('GET', '/api/v1/operators', DASHBOARD_READ));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.persisted).toBe(false);
    expect(data.data.operators).toEqual([]);
  });
});

describe('POST /api/v1/operators (#646)', () => {
  it('requires authentication', async () => {
    const res = await registerOperator(
      createMockRequest('POST', '/api/v1/operators', { body: { name: 'ACME' } }),
    );
    expect(res.status).toBe(401);
  });

  it('validates the body', async () => {
    const res = await registerOperator(
      createAuthenticatedRequest('POST', '/api/v1/operators', { body: {} }),
    );
    expect(res.status).toBe(400);
  });

  it('upserts an operator and honors verified for master keys', async () => {
    mockQuery.mockResolvedValueOnce({
      id: 1,
      slug: 'acme-hosting',
      name: 'ACME Hosting',
      website: null,
      contact: 'ops@acme.example',
      verified: true,
      created_at: '2026-07-01T00:00:00Z',
      updated_at: '2026-07-01T00:00:00Z',
    });

    const res = await registerOperator(
      createAuthenticatedRequest('POST', '/api/v1/operators', {
        body: { name: 'ACME Hosting', contact: 'ops@acme.example', verified: true },
      }),
    );
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.operator).toMatchObject({
      slug: 'acme-hosting',
      name: 'ACME Hosting',
      verified: true,
    });

    // verified flag passed through to the INSERT ($5).
    const [, params] = mockQuery.mock.calls[0]!;
    expect(params[4]).toBe(true);
  });

  it('returns 503 when the registry table is missing', async () => {
    mockQuery.mockRejectedValueOnce({ code: '42P01', message: 'relation does not exist' });

    const res = await registerOperator(
      createAuthenticatedRequest('POST', '/api/v1/operators', { body: { name: 'ACME' } }),
    );
    const data = await res.json();

    expect(res.status).toBe(503);
    expect(data.persisted).toBe(false);
  });
});

describe('GET /api/v1/operators/attributions (#646)', () => {
  it('lists stored attributions with operator info and source', async () => {
    mockQuery
      .mockResolvedValueOnce({ reg: 'skynet.operators' }) // registry probe
      .mockResolvedValueOnce([
        {
          node_key: 'acme-1',
          slug: 'acme',
          name: 'ACME Hosting',
          source: 'manual',
          confidence: '1.000',
          note: null,
        },
      ]);

    const res = await listAttributions(
      createMockRequest('GET', '/api/v1/operators/attributions', DASHBOARD_READ),
    );
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.persisted).toBe(true);
    expect(data.data.attributions).toEqual([
      {
        nodeKey: 'acme-1',
        operatorSlug: 'acme',
        operatorName: 'ACME Hosting',
        source: 'manual',
        confidence: 1,
        note: null,
      },
    ]);
  });
});

describe('POST /api/v1/operators/attributions (#646)', () => {
  it('stores a manual attribution', async () => {
    mockQuery.mockResolvedValueOnce({
      node_key: 'acme-1',
      slug: 'acme',
      name: 'ACME Hosting',
      source: 'manual',
      confidence: '1.000',
      note: 'claimed by ops',
    });

    const res = await storeAttribution(
      createAuthenticatedRequest('POST', '/api/v1/operators/attributions', {
        body: { nodeKey: 'ACME-1', operator: 'acme', note: 'claimed by ops' },
      }),
    );
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.attribution).toMatchObject({
      nodeKey: 'acme-1',
      operatorSlug: 'acme',
      source: 'manual',
    });

    // node key normalized before the upsert ($1).
    const [, params] = mockQuery.mock.calls[0]!;
    expect(params[0]).toBe('acme-1');
  });

  it('returns 404 for an unknown operator slug', async () => {
    mockQuery.mockResolvedValueOnce(null); // INSERT ... SELECT matched no operator

    const res = await storeAttribution(
      createAuthenticatedRequest('POST', '/api/v1/operators/attributions', {
        body: { nodeKey: 'n1', operator: 'ghost' },
      }),
    );
    expect(res.status).toBe(404);
  });

  it('rejects invalid input', async () => {
    const res = await storeAttribution(
      createAuthenticatedRequest('POST', '/api/v1/operators/attributions', {
        body: { nodeKey: 'n1' },
      }),
    );
    expect(res.status).toBe(400);
  });
});

describe('DELETE /api/v1/operators/attributions (#646)', () => {
  it('removes an existing attribution', async () => {
    mockQuery
      .mockResolvedValueOnce({ reg: 'skynet.operators' }) // registry probe
      .mockResolvedValueOnce({ node_key: 'acme-1' }); // DELETE ... RETURNING

    const res = await removeAttribution(
      createAuthenticatedRequest('DELETE', '/api/v1/operators/attributions', {
        body: { nodeKey: 'ACME-1' },
      }),
    );
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data).toMatchObject({ nodeKey: 'acme-1', deleted: true });
  });

  it('returns 404 when nothing was attributed', async () => {
    mockQuery
      .mockResolvedValueOnce({ reg: 'skynet.operators' })
      .mockResolvedValueOnce(null);

    const res = await removeAttribution(
      createAuthenticatedRequest('DELETE', '/api/v1/operators/attributions', {
        body: { nodeKey: 'ghost' },
      }),
    );
    expect(res.status).toBe(404);
  });
});
