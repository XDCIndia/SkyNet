import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SkyNetClient } from './index.js';

test('paginate follows next_cursor until null', async () => {
  const urls: string[] = [];
  const pages: Record<string, unknown> = {
    '': { success: true, data: [{ id: 3 }, { id: 2 }], next_cursor: 'c1' },
    c1: { success: true, data: [{ id: 1 }], next_cursor: null },
  };
  const f = (async (url: string) => {
    urls.push(url);
    const body = pages[new URL(url).searchParams.get('cursor') ?? ''];
    return { ok: true, status: 200, json: async () => body };
  }) as unknown as typeof fetch;
  const c = new SkyNetClient({ baseUrl: 'https://sn.test', fetch: f });
  const ids: number[] = [];
  for await (const row of c.paginate<{ id: number }>('/api/v1/alerts', { limit: 2 })) ids.push(row.id);
  assert.deepEqual(ids, [3, 2, 1]);
  assert.equal(urls.length, 2);
  assert.match(urls[1]!, /limit=2&cursor=c1/);
});

test('getPage reads nodes + pagination.next_cursor', async () => {
  const f = (async () => ({
    ok: true,
    status: 200,
    json: async () => ({ success: true, nodes: [{ id: 'a' }], pagination: { next_cursor: 'zz' } }),
  })) as unknown as typeof fetch;
  const c = new SkyNetClient({ baseUrl: 'https://sn.test', fetch: f });
  assert.deepEqual(await c.getPage('/api/v1/nodes'), { items: [{ id: 'a' }], nextCursor: 'zz' });
});
