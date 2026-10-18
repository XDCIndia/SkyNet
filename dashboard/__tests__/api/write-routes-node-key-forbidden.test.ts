import { describe, it, expect, vi } from 'vitest';

// #1089: POST /api/v1/nodes/register mints a key for any anonymous caller with
// permissions heartbeat/metrics/notifications/errors. That key passes
// authenticateRequest().valid, which is all ~60 write routes used to check.
// This pins that such a key now gets 403 on the write routes named in the
// issue, and that a master key ('*') still gets past the gate.

const REGISTERED = ['heartbeat', 'metrics', 'notifications', 'errors'];
let perms: string[] = REGISTERED;

vi.mock('@/lib/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth')>();
  return {
    ...actual,
    authenticateRequest: vi.fn(async () => ({ valid: true, nodeId: 'node-uuid-1', permissions: perms })),
  };
});
vi.mock('@/lib/db', () => ({
  query: vi.fn(async () => ({ rows: [] })),
  queryAll: vi.fn(async () => []),
  queryOne: vi.fn(async () => null),
  withTransaction: vi.fn(async () => null),
  getPool: vi.fn(),
}));

const req = (url: string, method: string) =>
  new Request(`http://localhost${url}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer registered-node-key' },
    body: JSON.stringify({}),
  }) as never;

const ctx = { params: Promise.resolve({ id: 'some-other-node' }) } as never;

const CASES: Array<[string, string, string]> = [
  ['alerts silences', '@/app/api/v1/alerts/silences/route', 'POST'],
  ['alert channels (POST)', '@/app/api/v1/alerts/channels/route', 'POST'],
  ['alert channels (PUT)', '@/app/api/v1/alerts/channels/route', 'PUT'],
  ['alert channels (DELETE)', '@/app/api/v1/alerts/channels/route', 'DELETE'],
  ['replication sinks', '@/app/api/v1/replication/sinks/route', 'POST'],
  ['monitoring config', '@/app/api/v1/monitoring/config/route', 'POST'],
  ['issues bulk', '@/app/api/v1/issues/bulk/route', 'POST'],
  ['commands for another node', '@/app/api/v1/nodes/[id]/commands/route', 'POST'],
];

describe('write routes reject a key minted by /nodes/register (#1089)', () => {
  it.each(CASES)('%s -> 403', async (_label, mod, method) => {
    perms = REGISTERED;
    const handler = (await import(/* @vite-ignore */ mod))[method] as (r: never, c: never) => Promise<Response>;
    const res = await handler(req('/api/x', method), ctx);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('a master key is not rejected by the gate', async () => {
    perms = ['*'];
    const { POST } = await import('@/app/api/v1/alerts/silences/route');
    const res = await (POST as unknown as (r: never, c: never) => Promise<Response>)(req('/api/x', 'POST'), ctx);
    expect(res.status).not.toBe(403);
    expect(res.status).not.toBe(401);
  });
});
