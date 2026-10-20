/**
 * #1159 /api/v1/watchlist: validation, auth, duplicate rejection, CRUD.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET, POST, DELETE } from '@/app/api/v1/watchlist/route';
import { createMockRequest, createAuthenticatedRequest, mockQuery } from '@/lib/test-utils';

const ADDR = '0x' + 'AB'.repeat(20);
const LOWER = ADDR.toLowerCase();

const row = {
  id: 1, operator_id: 3, address: LOWER,
  on_penalty: true, on_resign: true, on_reward_shortfall: false, on_missed_seal: true,
  created_at: '2026-10-20T00:00:00Z',
};

function route(sql: string) {
  if (sql.includes('FROM skynet.operators')) return { rows: [{ id: 3 }] };
  return { rows: [] };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockQuery.mockReset();
  mockQuery.mockImplementation(async (sql: string) => route(sql));
});

describe('watchlist auth', () => {
  it('rejects unauthenticated requests', async () => {
    const get = await GET(createMockRequest('GET', '/api/v1/watchlist?operator=acme'));
    expect(get.status).toBe(401);
    const post = await POST(createMockRequest('POST', '/api/v1/watchlist', { body: { operator: 'acme', address: ADDR } }));
    expect(post.status).toBe(401);
    const del = await DELETE(createMockRequest('DELETE', `/api/v1/watchlist?operator=acme&address=${ADDR}`));
    expect(del.status).toBe(401);
  });
});

describe('POST /api/v1/watchlist', () => {
  it('stores a normalized lower-case 0x address with toggles', async () => {
    mockQuery.mockImplementation(async (sql: string) =>
      sql.includes('INSERT INTO skynet.watchlist') ? { rows: [row] } : route(sql));
    const res = await POST(createAuthenticatedRequest('POST', '/api/v1/watchlist', {
      body: { operator: 'acme', address: 'xdc' + 'AB'.repeat(20), onRewardShortfall: false },
    }));
    expect(res.status).toBe(201);
    const insert = mockQuery.mock.calls.find(([s]: [string]) => s.includes('INSERT INTO skynet.watchlist'))!;
    expect(insert[1]).toEqual([3, LOWER, true, true, false, true]);
    expect((await res.json()).data.entry).toMatchObject({ address: LOWER, onRewardShortfall: false });
  });

  it('rejects a malformed address (400)', async () => {
    const res = await POST(createAuthenticatedRequest('POST', '/api/v1/watchlist', {
      body: { operator: 'acme', address: '0x123' },
    }));
    expect(res.status).toBe(400);
  });

  it('rejects a duplicate address for the same operator (409)', async () => {
    // INSERT ... ON CONFLICT DO NOTHING returns no row on a duplicate
    const res = await POST(createAuthenticatedRequest('POST', '/api/v1/watchlist', {
      body: { operator: 'acme', address: ADDR },
    }));
    expect(res.status).toBe(409);
  });

  it('404 for an unknown operator', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    const res = await POST(createAuthenticatedRequest('POST', '/api/v1/watchlist', {
      body: { operator: 'nobody', address: ADDR },
    }));
    expect(res.status).toBe(404);
  });

  it('503 when migration 262 is not applied', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO skynet.watchlist')) throw Object.assign(new Error('no table'), { code: '42P01' });
      return route(sql);
    });
    const res = await POST(createAuthenticatedRequest('POST', '/api/v1/watchlist', {
      body: { operator: 'acme', address: ADDR },
    }));
    expect(res.status).toBe(503);
  });
});

describe('GET / DELETE /api/v1/watchlist', () => {
  it('lists the operator watchlist', async () => {
    mockQuery.mockImplementation(async (sql: string) =>
      sql.includes('FROM skynet.watchlist') ? { rows: [row] } : route(sql));
    const res = await GET(createAuthenticatedRequest('GET', '/api/v1/watchlist?operator=acme'));
    expect(res.status).toBe(200);
    expect((await res.json()).data.watchlist).toHaveLength(1);
  });

  it('GET requires the operator parameter', async () => {
    const res = await GET(createAuthenticatedRequest('GET', '/api/v1/watchlist'));
    expect(res.status).toBe(400);
  });

  it('removes an entry, 404 when absent', async () => {
    mockQuery.mockImplementation(async (sql: string) =>
      sql.includes('DELETE FROM skynet.watchlist') ? { rows: [{ id: 1 }] } : route(sql));
    const ok = await DELETE(createAuthenticatedRequest('DELETE', `/api/v1/watchlist?operator=acme&address=${ADDR}`));
    expect(ok.status).toBe(200);

    mockQuery.mockImplementation(async (sql: string) => route(sql));
    const missing = await DELETE(createAuthenticatedRequest('DELETE', `/api/v1/watchlist?operator=acme&address=${ADDR}`));
    expect(missing.status).toBe(404);
  });
});
