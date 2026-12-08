import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@/services/audit-log', () => ({
  auditLog: vi.fn().mockResolvedValue({ ok: true }),
  extractRequestMeta: () => ({ actor: 'test-admin', ipAddress: null, userAgent: null }),
}));

import { POST, GET } from '@/app/api/v1/network/genesis/route';
import { GET as forksGET } from '@/app/api/v1/stats/forks/route';
import { createMockRequest, createAuthenticatedRequest, mockQuery } from '@/lib/test-utils';

const CONFIG = {
  chainId: 20200, homesteadBlock: 1, byzantiumBlock: 4, constantinopleBlock: 1800, cancunBlock: 3600,
  tipSigningBlock: 450,
  XDPoS: { period: 1, epoch: 900, v2: { switchBlock: 2700 }, pqConsensusBlock: 3150 },
};

describe('POST /api/v1/network/genesis (#1266)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('refuses a request without a token', async () => {
    const res = await POST(createMockRequest('POST', '/api/v1/network/genesis', { body: { genesis: { config: CONFIG } } }));
    expect(res.status).toBe(401);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('stores only the config of an uploaded genesis and returns its schedule', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 1 });
    const res = await POST(createAuthenticatedRequest('POST', '/api/v1/network/genesis', {
      body: { genesis: { config: CONFIG, alloc: { '0xabc': { balance: '1' } } }, label: 'PQ Devnet 20200' },
    }));
    const body = await res.json();
    expect(res.status).toBe(201);
    expect(body.data.chainId).toBe(20200);
    expect(body.data.schedule.label).toBe('PQ Devnet 20200');
    expect(body.data.schedule.upgrades.find((u: any) => u.name.startsWith('PQ consensus')).block).toBe(3150);
    const [sql, params] = mockQuery.mock.calls[0]!;
    expect(sql).toMatch(/INSERT INTO skynet\.chain_genesis/);
    expect(params[0]).toBe(20200);
    expect(JSON.parse(params[2])).toEqual(CONFIG); // no alloc stored
  });

  it('refuses a chain that has a built-in schedule (409)', async () => {
    const res = await POST(createAuthenticatedRequest('POST', '/api/v1/network/genesis', {
      body: { genesis: { config: { ...CONFIG, chainId: 50 } } },
    }));
    expect(res.status).toBe(409);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('refuses a genesis whose chainId differs from the chain picked on the page', async () => {
    const res = await POST(createAuthenticatedRequest('POST', '/api/v1/network/genesis', {
      body: { genesis: CONFIG, chainId: 20201 },
    }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/does not match/);
  });

  it('refuses a file with no config', async () => {
    const res = await POST(createAuthenticatedRequest('POST', '/api/v1/network/genesis', { body: { genesis: { alloc: {} } } }));
    expect(res.status).toBe(400);
  });
});

describe('GET /api/v1/network/genesis', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns null for a chain with no upload', async () => {
    mockQuery.mockResolvedValueOnce(null);
    const res = await GET(createMockRequest('GET', '/api/v1/network/genesis?chainId=424242'));
    expect((await res.json()).data).toBeNull();
  });
});

describe('GET /api/v1/stats/forks for a chain with an uploaded genesis (#1266)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('serves the schedule derived from the stored genesis', async () => {
    mockQuery
      .mockResolvedValueOnce({ chain_id: 20200, label: 'PQ Devnet 20200', config: CONFIG }) // chain_genesis
      .mockResolvedValueOnce({ tip: '3200' });                                              // stats_blocks tip
    const res = await forksGET(createMockRequest('GET', '/api/v1/stats/forks?chainId=20200'));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({ chainId: 20200, label: 'PQ Devnet 20200', source: 'genesis', blockPeriodSeconds: 1, tip: 3200 });
    expect(body.data.active.name).toBe('PQ consensus (ML-DSA votes / QC / TC)');
    expect(body.data.next).toMatchObject({ name: 'Cancun', block: 3600 });
  });

  it('still returns schedule null for a chain with neither a built-in nor an upload', async () => {
    mockQuery.mockResolvedValueOnce(null);
    const res = await forksGET(createMockRequest('GET', '/api/v1/stats/forks?chainId=424242'));
    expect((await res.json()).data).toMatchObject({ chainId: 424242, schedule: null, source: null });
  });

  it('keeps built-in chains working without touching chain_genesis', async () => {
    mockQuery.mockResolvedValueOnce({ tip: '100' });
    const res = await forksGET(createMockRequest('GET', '/api/v1/stats/forks?chainId=50'));
    const body = await res.json();
    expect(body.data.source).toBe('builtin');
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(mockQuery.mock.calls[0]![0]).toMatch(/stats_blocks/);
  });
});
