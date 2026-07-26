import { describe, it, expect, beforeEach } from 'vitest';
import { GET } from '@/app/api/v1/consensus/validators/route';
import { createMockRequest, mockPgClient } from '@/lib/test-utils';

// The route instantiates its own pg Pool (mocked in test-utils) and calls
// client.query directly. All queries resolve to empty rows by default.
function validatorQueryCall(): [string, unknown[]] {
  const call = mockPgClient.query.mock.calls.find(
    ([sql]) => typeof sql === 'string' && sql.includes('FROM skynet.masternode_snapshots')
  );
  expect(call).toBeDefined();
  return call as [string, unknown[]];
}

describe('GET /api/v1/consensus/validators parameter binding (#356)', () => {
  beforeEach(() => {
    mockPgClient.query.mockClear();
    mockPgClient.query.mockResolvedValue({ rows: [] });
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
    const epochLookup = mockPgClient.query.mock.calls.find(
      ([sql]) => typeof sql === 'string' && sql.includes('consensus_epoch')
    );
    expect(epochLookup).toBeDefined();
  });
});
