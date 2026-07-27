import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/network/stake-concentration/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

describe('GET /api/v1/network/stake-concentration (#677)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns an empty report when no stake snapshots exist', async () => {
    mockQuery.mockResolvedValueOnce([]); // skynet.masternode_snapshots

    const req = createMockRequest('GET', '/api/v1/network/stake-concentration', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.available).toBe(true);
    expect(data.data.masternodeCount).toBe(0);
    expect(data.data.entityCount).toBe(0);
    expect(data.data.topEntity).toBeNull();
  });

  it('groups masternodes by owner and computes stake-weighted metrics', async () => {
    mockQuery.mockResolvedValueOnce([
      { address: '0xa1', owner: '0xownerA', stake_xdc: '30000' },
      { address: '0xa2', owner: '0xownerA', stake_xdc: '30000' },
      { address: '0xb1', owner: '0xownerB', stake_xdc: '20000' },
      { address: '0xc1', owner: null, stake_xdc: '20000' },
    ]);

    const req = createMockRequest('GET', '/api/v1/network/stake-concentration', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.available).toBe(true);
    expect(data.data.masternodeCount).toBe(4);
    expect(data.data.totalStakeXdc).toBe(100000);
    expect(data.data.entityCount).toBe(3);
    expect(data.data.multiMasternodeEntities).toBe(1);
    expect(data.data.topEntity.key).toBe('0xownera');
    expect(data.data.topEntity.share).toBe(0.6);
    expect(data.data.nakamotoCoefficient).toBe(1);
    expect(data.data.supermajorityCoefficient).toBe(2);
  });

  it('degrades to available:false when masternode_snapshots is missing', async () => {
    mockQuery.mockRejectedValueOnce({ code: '42P01', message: 'relation does not exist' });

    const req = createMockRequest('GET', '/api/v1/network/stake-concentration', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.available).toBe(false);
  });

  it('returns 500 when the input query fails unexpectedly', async () => {
    mockQuery.mockRejectedValueOnce(new Error('connection refused'));

    const req = createMockRequest('GET', '/api/v1/network/stake-concentration', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(500);
    expect(data.success).toBe(false);
  });
});
