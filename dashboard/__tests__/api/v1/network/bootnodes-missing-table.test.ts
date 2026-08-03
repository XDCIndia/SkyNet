import { describe, it, expect, vi, beforeEach } from 'vitest';

// GET /api/v1/network/bootnodes returned HTTP 500 on every request in
// production — verified live 2026-08-03 against the deployed instance, and
// unauthenticated, because isDashboardReadRequest() lets browser reads through
// without a key.
//
// Cause: skynet.bootnodes does not exist. Its DDL lives under lib/db/ rather
// than migrations/, and the migration runner only scans migrations/, so it was
// never applied. Postgres raises 42P01 (undefined_table) and the route's catch
// mapped everything to a generic 500.
//
// The fix degrades to an explicitly-unavailable empty result. Two things are
// being pinned here, and the second matters more than the first:
//
//   1. it no longer 500s;
//   2. it does NOT report an empty list as a successful measurement. A bare
//      `{bootnodes: []}` would read as "collection works, there are none" —
//      which is the absent-data-as-healthy defect class of #883/#850. So the
//      response carries available:false plus a reason naming the real cause.
//
// Any other database error must still surface as 500: a connection failure or a
// syntax error is not "bootnode collection isn't deployed", and quietly
// flattening those into an empty success would hide real outages.

const queryAll = vi.fn();

vi.mock('@/lib/db', () => ({
  queryAll: (...args: unknown[]) => queryAll(...args),
  query: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
  isDashboardReadRequest: () => true,
  authenticateRequest: vi.fn(async () => ({ valid: true, permissions: ['*'] })),
  unauthorizedResponse: () => new Response('unauthorized', { status: 401 }),
  hasPermission: () => true,
  forbiddenResponse: () => new Response('forbidden', { status: 403 }),
}));

const REQ = () =>
  new Request('http://localhost/api/v1/network/bootnodes?network=mainnet') as never;

function pgError(code: string): Error & { code: string } {
  const e = new Error(`relation "skynet.bootnodes" does not exist`) as Error & { code: string };
  e.code = code;
  return e;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('GET /api/v1/network/bootnodes — missing table must not 500', () => {
  it('degrades to available:false when the table does not exist (42P01)', async () => {
    queryAll.mockRejectedValueOnce(pgError('42P01'));
    const { GET } = await import('@/app/api/v1/network/bootnodes/route');

    const res = await GET(REQ());
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.available).toBe(false);
    expect(body.bootnodes).toEqual([]);
  });

  it('the reason names the ACTUAL cause, not a generic failure', async () => {
    // The whole point of the reason field: a caller must be able to tell
    // "not deployed" apart from "deployed and empty" without reading our source.
    queryAll.mockRejectedValueOnce(pgError('42P01'));
    const { GET } = await import('@/app/api/v1/network/bootnodes/route');

    const body = await (await GET(REQ())).json();
    expect(body.reason).toBeTruthy();
    expect(body.reason).toMatch(/does not exist/i);
    expect(body.reason).toMatch(/migration/i);
  });

  it('does NOT present the empty list as a successful measurement', async () => {
    // Guards the regression that would be worse than the 500: swapping a loud
    // failure for a silent zero.
    queryAll.mockRejectedValueOnce(pgError('42P01'));
    const { GET } = await import('@/app/api/v1/network/bootnodes/route');

    const body = await (await GET(REQ())).json();
    expect(body.available, 'an empty list must never be reported as available').toBe(false);
  });

  it('still returns 500 for any OTHER database error', async () => {
    // A connection failure is not "collection isn't deployed". Flattening every
    // error into an empty success would hide real outages — which is the
    // opposite mistake and the easier one to make.
    queryAll.mockRejectedValueOnce(pgError('08006')); // connection_failure
    const { GET } = await import('@/app/api/v1/network/bootnodes/route');

    const res = await GET(REQ());
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.success).toBe(false);
  });

  it('returns the rows normally when the table does exist', async () => {
    queryAll.mockResolvedValueOnce([
      {
        enode: 'enode://abc@1.2.3.4:30303',
        network: 'mainnet',
        client_type: 'geth',
        ip: '1.2.3.4',
        port: 30303,
        last_seen: '2026-08-03T00:00:00.000Z',
      },
    ]);
    const { GET } = await import('@/app/api/v1/network/bootnodes/route');

    const res = await GET(REQ());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.bootnodes).toHaveLength(1);
    expect(body.bootnodes[0].clientType).toBe('geth');
    // available is only present on the degraded path, so a healthy response
    // must not be mistaken for one.
    expect(body.available).toBeUndefined();
  });
});
