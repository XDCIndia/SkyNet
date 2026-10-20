import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

const upsert = vi.fn();
const del = vi.fn();
const list = vi.fn();
vi.mock('@/lib/db/queries/push-devices', async (orig) => ({
  ...(await orig<typeof import('@/lib/db/queries/push-devices')>()),
  upsertPushDevice: (...a: unknown[]) => upsert(...a),
  deletePushDevice: (...a: unknown[]) => del(...a),
  listPushTokens: (...a: unknown[]) => list(...a),
}));
vi.mock('@/lib/db', () => ({ query: vi.fn() }));

import { GET, POST, DELETE } from '@/app/api/v1/push/devices/route';

const TOKEN = 'ExponentPushToken[abc123]';
function req(method: string, body?: unknown, auth = true) {
  return new NextRequest('http://localhost/api/v1/push/devices', {
    method,
    headers: { ...(auth ? { authorization: 'Bearer master' } : {}), 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe('/api/v1/push/devices (#1161)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.API_KEYS = 'master';
  });

  it('rejects unauthenticated calls', async () => {
    expect((await POST(req('POST', { token: TOKEN }, false))).status).toBe(401);
    expect(upsert).not.toHaveBeenCalled();
  });

  it('rejects non-Expo tokens', async () => {
    expect((await POST(req('POST', { token: 'nope' }))).status).toBe(400);
  });

  it('registers a token under a key-derived owner', async () => {
    const res = await POST(req('POST', { token: TOKEN, platform: 'ios' }));
    expect(res.status).toBe(200);
    expect(upsert).toHaveBeenCalledWith(expect.stringMatching(/^key:[0-9a-f]{16}$/), TOKEN, 'ios');
  });

  it('deletes only for the caller owner', async () => {
    del.mockResolvedValue(true);
    const res = await DELETE(req('DELETE', { token: TOKEN }));
    expect(await res.json()).toEqual({ ok: true, removed: true });
    expect(del).toHaveBeenCalledWith(expect.stringMatching(/^key:/), TOKEN);
  });

  it('counts own devices', async () => {
    list.mockResolvedValue([TOKEN]);
    expect(await (await GET(req('GET'))).json()).toEqual({ devices: 1 });
  });
});
