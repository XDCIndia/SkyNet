import { describe, it, expect, beforeEach } from 'vitest';
import { GET } from '@/app/api/v1/consensus/validators/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

// #818: the route previously instantiated its own pg Pool (mocked via
// mockPgClient in test-utils) and called client.query directly. It now uses
// the shared query() helper from '@/lib/db', which routes through mockQuery.
// All queries resolve to empty rows by default.
function validatorQueryCall(): [string, unknown[]] {
  const call = mockQuery.mock.calls.find(
    ([sql]) => typeof sql === 'string' && sql.includes('FROM skynet.masternode_snapshots')
  );
  expect(call).toBeDefined();
  return call as [string, unknown[]];
}

describe('GET /api/v1/consensus/validators parameter binding (#356)', () => {
  beforeEach(() => {
    mockQuery.mockClear();
    mockQuery.mockResolvedValue({ rows: [] });
  });

  it('binds limit as a $n parameter instead of interpolating it', async () => {
    const req = createMockRequest('GET', '/api/v1/consensus/validators?limit=50&epoch=7');
    const res = await GET(req);

    expect(res.status).toBe(200);
    const [sql, params] = validatorQueryCall();
    expect(sql).toContain('LIMIT $2');
    expect(sql).not.toContain('LIMIT 50');
    expect(params).toEqual([7, 50]);
  });

  it('binds filter and limit sequentially when a status filter is given', async () => {
    const req = createMockRequest('GET', '/api/v1/consensus/validators?limit=10&filter=active&epoch=7');
    const res = await GET(req);

    expect(res.status).toBe(200);
    const [sql, params] = validatorQueryCall();
    expect(sql).toContain('AND status = $2');
    expect(sql).toContain('LIMIT $3');
    expect(params).toEqual([7, 'active', 10]);
  });

  it('falls back to the default limit on non-numeric input instead of failing', async () => {
    const req = createMockRequest('GET', '/api/v1/consensus/validators?limit=abc&epoch=7');
    const res = await GET(req);

    expect(res.status).toBe(200);
    const [sql, params] = validatorQueryCall();
    expect(sql).toMatch(/LIMIT \$\d+/);
    expect(params[params.length - 1]).toBe(100);
  });

  it('falls back to the current epoch on non-numeric epoch input', async () => {
    // epoch=abc -> NaN -> 0 -> route queries for the latest epoch first.
    const req = createMockRequest('GET', '/api/v1/consensus/validators?epoch=abc');
    const res = await GET(req);

    expect(res.status).toBe(200);
    // #835: the epoch lookup no longer reads node_metrics.consensus_epoch
    // (NULL in every row — see lib/consensus-epoch.ts) — it reads the
    // latest epoch out of skynet.masternode_snapshots instead, with no
    // `WHERE epoch = $n` filter (that's the *next* query, which fetches the
    // validators for that epoch).
    const epochLookup = mockQuery.mock.calls.find(
      ([sql]) =>
        typeof sql === 'string' &&
        sql.includes('FROM skynet.masternode_snapshots') &&
        !sql.includes('WHERE epoch')
    );
    expect(epochLookup, 'expected a masternode_snapshots epoch lookup with no epoch filter').toBeDefined();
    expect(epochLookup![0]).not.toContain('consensus_epoch');
  });
});
