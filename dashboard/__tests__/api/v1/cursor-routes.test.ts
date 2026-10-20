import { describe, it, expect, vi } from 'vitest';

vi.mock('@/lib/auth', () => ({
  authenticateRequest: vi.fn(async () => ({ valid: true, permissions: ['admin'] })),
  unauthorizedResponse: vi.fn(),
  hasPermission: vi.fn(() => true),
  requirePermission: vi.fn(() => null),
  isDashboardReadRequest: vi.fn(() => true),
}));
const queryAll = vi.fn();
vi.mock('@/lib/db', () => ({ queryAll: (...a: unknown[]) => queryAll(...a), query: vi.fn(), queryOne: vi.fn(), withTransaction: vi.fn() }));
vi.mock('@/lib/cache', () => ({
  withCache: (_k: string, fn: () => unknown) => fn(),
  invalidateByTag: vi.fn(),
  generateCacheKey: () => 'k',
  CACHE_TTLS: { incidents: 1 },
}));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

import { GET as alertsGet } from '@/app/api/v1/alerts/route';
import { GET as nodesGet } from '@/app/api/v1/nodes/route';
import { encodeCursor, decodeCursor } from '@/lib/pagination';

const req = (path: string) => new Request(`https://sn.test${path}`) as any;

describe('cursor list routes (#1151)', () => {
  it('alerts: bad cursor -> 400', async () => {
    const res = await alertsGet(req('/api/v1/alerts?cursor=not-a-cursor!'));
    expect(res.status).toBe(400);
  });

  it('alerts: emits next_cursor and applies keyset predicate', async () => {
    const rows = [3, 2, 1].map((id) => ({ id, cursor_key: `2026-01-01T00:00:0${id}+00`, title: 't' }));
    queryAll.mockResolvedValue(rows);
    const cursor = encodeCursor('2026-02-01T00:00:00+00', 9);
    const res = await alertsGet(req(`/api/v1/alerts?limit=2&cursor=${cursor}`));
    const body = await res.json();
    expect(body.data.map((r: any) => r.id)).toEqual([3, 2]);
    expect(body.data[0].cursor_key).toBeUndefined();
    expect(decodeCursor(body.next_cursor)).toEqual({ sortKey: '2026-01-01T00:00:02+00', id: 2 });
    const [sql, vals] = queryAll.mock.calls.at(-1)!;
    expect(sql).toMatch(/\(i\.detected_at, i\.id\) < /);
    expect(vals.slice(0, 2)).toEqual(['2026-02-01T00:00:00+00', 9]);
  });

  it('alerts: legacy plain-id cursor still works (id < n)', async () => {
    queryAll.mockResolvedValue([]);
    const res = await alertsGet(req('/api/v1/alerts?cursor=123'));
    expect(res.status).toBe(200);
    const [sql, vals] = queryAll.mock.calls.at(-1)!;
    expect(sql).toMatch(/i\.id < \$1::bigint/);
    expect(vals[0]).toBe('123');
  });

  it('nodes: bad cursor -> 400 before touching the db', async () => {
    const res = await nodesGet(req('/api/v1/nodes?cursor=zzz%20'));
    expect(res.status).toBe(400);
  });
});
