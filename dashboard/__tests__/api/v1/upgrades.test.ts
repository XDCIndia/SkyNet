import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET as listUpgrades, POST as createUpgrade } from '@/app/api/v1/upgrades/route';
import { PATCH as updateUpgrade, DELETE as deleteUpgrade } from '@/app/api/v1/upgrades/[id]/route';
import { createMockRequest, createAuthenticatedRequest, mockPgPool, mockQuery } from '@/lib/test-utils';

// #502: protocol-upgrade descriptors are world-readable but admin-only to mutate.

const VALID_BODY = {
  name: 'XDPoS 2.1 fork',
  network: 'mainnet',
  targetBlock: 90900,
  minClientVersions: { XDC: 'v2.6.8' },
  notes: 'Mandatory upgrade',
};

const STORED_ROW = {
  id: 1,
  name: 'XDPoS 2.1 fork',
  network: 'mainnet',
  target_block: '90900',
  target_time: null,
  min_client_versions: { XDC: 'v2.6.8' },
  status: 'scheduled',
  notes: 'Mandatory upgrade',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

function asNodeKey() {
  // authenticateRequest → skynet.api_keys lookup, then last_used_at touch
  mockPgPool.query
    .mockResolvedValueOnce({
      rows: [{ node_id: 'node-1', permissions: ['heartbeat', 'metrics'] }],
    })
    .mockResolvedValueOnce({ rows: [] });
}

function ctx(id: string) {
  return { params: Promise.resolve({ id }) };
}

describe('/api/v1/upgrades descriptor CRUD (#502)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('GET lists descriptors without auth (dashboard read)', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [STORED_ROW] });

    const res = await listUpgrades(createMockRequest('GET', '/api/v1/upgrades'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data).toHaveLength(1);
  });

  it('GET returns 503 when migration 111 is not applied', async () => {
    mockQuery.mockRejectedValueOnce(
      Object.assign(new Error('relation does not exist'), { code: '42P01' })
    );

    const res = await listUpgrades(createMockRequest('GET', '/api/v1/upgrades'));
    expect(res.status).toBe(503);
  });

  it('POST returns 401 without a token', async () => {
    const res = await createUpgrade(
      createMockRequest('POST', '/api/v1/upgrades', { body: VALID_BODY })
    );
    expect(res.status).toBe(401);
  });

  it('POST returns 403 for a node-scoped key', async () => {
    asNodeKey();
    const res = await createUpgrade(
      createMockRequest('POST', '/api/v1/upgrades', {
        headers: { Authorization: 'Bearer xdc_node_scoped_key' },
        body: VALID_BODY,
      })
    );
    expect(res.status).toBe(403);
  });

  it('POST creates a descriptor for a master key', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [STORED_ROW] });

    const res = await createUpgrade(
      createAuthenticatedRequest('POST', '/api/v1/upgrades', { body: VALID_BODY })
    );
    const body = await res.json();

    expect(res.status).toBe(201);
    expect(body.success).toBe(true);
    expect(body.data.id).toBe(1);

    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain('INSERT INTO skynet.protocol_upgrades');
    expect(params[0]).toBe('XDPoS 2.1 fork');
    expect(params[2]).toBe(90900);
    expect(JSON.parse(params[4])).toEqual({ XDC: 'v2.6.8' });
  });

  it('POST rejects invalid bodies with 400', async () => {
    const res = await createUpgrade(
      createAuthenticatedRequest('POST', '/api/v1/upgrades', {
        body: { name: 'no target' }, // missing targetBlock/targetTime
      })
    );
    expect(res.status).toBe(400);
  });

  it('PATCH returns 403 for a node-scoped key', async () => {
    asNodeKey();
    const res = await updateUpgrade(
      createMockRequest('PATCH', '/api/v1/upgrades/1', {
        headers: { Authorization: 'Bearer xdc_node_scoped_key' },
        body: { status: 'completed' },
      }),
      ctx('1')
    );
    expect(res.status).toBe(403);
  });

  it('PATCH updates whitelisted fields only', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ ...STORED_ROW, status: 'completed' }] });

    const res = await updateUpgrade(
      createAuthenticatedRequest('PATCH', '/api/v1/upgrades/1', {
        body: { status: 'completed', evilColumn: 'drop table' } as any,
      }),
      ctx('1')
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.status).toBe('completed');

    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain('UPDATE skynet.protocol_upgrades SET status = $1');
    expect(sql).not.toContain('evilColumn');
    expect(params).toEqual(['completed', 1]);
  });

  it('PATCH returns 400 when no updatable fields are provided', async () => {
    const res = await updateUpgrade(
      createAuthenticatedRequest('PATCH', '/api/v1/upgrades/1', { body: {} }),
      ctx('1')
    );
    expect(res.status).toBe(400);
  });

  it('PATCH returns 404 for a missing descriptor', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const res = await updateUpgrade(
      createAuthenticatedRequest('PATCH', '/api/v1/upgrades/999', { body: { status: 'active' } }),
      ctx('999')
    );
    expect(res.status).toBe(404);
  });

  it('PATCH rejects non-numeric ids', async () => {
    const res = await updateUpgrade(
      createAuthenticatedRequest('PATCH', '/api/v1/upgrades/abc', { body: { status: 'active' } }),
      ctx('abc')
    );
    expect(res.status).toBe(400);
  });

  it('DELETE removes a descriptor for a master key', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 1 }] });

    const res = await deleteUpgrade(
      createAuthenticatedRequest('DELETE', '/api/v1/upgrades/1'),
      ctx('1')
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.id).toBe(1);
    expect(mockQuery.mock.calls[0][0]).toContain('DELETE FROM skynet.protocol_upgrades');
  });

  it('DELETE returns 403 for a node-scoped key', async () => {
    asNodeKey();
    const res = await deleteUpgrade(
      createMockRequest('DELETE', '/api/v1/upgrades/1', {
        headers: { Authorization: 'Bearer xdc_node_scoped_key' },
      }),
      ctx('1')
    );
    expect(res.status).toBe(403);
  });
});
