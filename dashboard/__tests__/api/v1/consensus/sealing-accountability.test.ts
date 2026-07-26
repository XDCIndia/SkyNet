import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/consensus/sealing-accountability/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

const mockGetEpochSealing = vi.fn();

vi.mock('@/lib/sealing-accountability', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    getEpochSealing: (...args: any[]) => mockGetEpochSealing(...args),
  };
});

const MN_A = '0x' + 'aa'.repeat(20);
const MN_B = '0x' + 'bb'.repeat(20);

function epochResult(epoch: number, status = 'ok') {
  return {
    epoch,
    startBlock: epoch * 900,
    endBlock: epoch * 900 + 899,
    status,
    source: 'cache',
    error: status === 'ok' ? undefined : 'RPC unavailable: boom',
    masternodes: [
      { address: MN_A, xdcAddress: 'xdc' + 'aa'.repeat(20), assignedSlots: 450, sealedSlots: 450, missedSlots: 0, sealRate: 100 },
      { address: MN_B, xdcAddress: 'xdc' + 'bb'.repeat(20), assignedSlots: 450, sealedSlots: 400, missedSlots: 50, sealRate: 88.89 },
    ],
    summary: { masternodeCount: 2, assignedSlots: 900, sealedSlots: 850, missedSlots: 50, observedBlocks: 850, sealRate: 94.44 },
    computedAt: new Date('2026-01-01T00:00:00Z').toISOString(),
  };
}

const readHeaders = { 'x-dashboard-read': '1' };

describe('GET /api/v1/consensus/sealing-accountability', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns recent epoch summary + latest detail when epoch is omitted', async () => {
    mockQuery.mockResolvedValueOnce([
      { epoch: 100, masternode_count: 2, assigned_slots: 900, sealed_slots: 850, missed_slots: 50, computed_at: new Date() },
      { epoch: 99, masternode_count: 2, assigned_slots: 900, sealed_slots: 900, missed_slots: 0, computed_at: new Date() },
    ]);
    mockGetEpochSealing.mockResolvedValueOnce(epochResult(100));

    const req = createMockRequest('GET', '/api/v1/consensus/sealing-accountability', { headers: readHeaders });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.status).toBe('ok');
    expect(data.data.recentEpochs).toHaveLength(2);
    expect(data.data.recentEpochs[0].sealRate).toBeCloseTo(94.44, 2);
    expect(data.data.latest.epoch).toBe(100);
    expect(mockGetEpochSealing).toHaveBeenCalledWith(100);
  });

  it('returns no_data when nothing has been computed yet', async () => {
    mockQuery.mockResolvedValueOnce([]); // no cached epochs

    const req = createMockRequest('GET', '/api/v1/consensus/sealing-accountability', { headers: readHeaders });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.status).toBe('no_data');
    expect(data.data.latest).toBeNull();
  });

  it('returns a specific epoch when ?epoch=N is given', async () => {
    mockQuery.mockResolvedValueOnce([{ max_number: '9000000' }]); // current epoch ~10000
    mockGetEpochSealing.mockResolvedValueOnce(epochResult(9999));

    const req = createMockRequest('GET', '/api/v1/consensus/sealing-accountability?epoch=9999', { headers: readHeaders });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.epoch).toBe(9999);
    expect(data.data.masternodes).toHaveLength(2);
  });

  it('filters by masternode when ?masternode= is given', async () => {
    mockQuery.mockResolvedValueOnce([{ max_number: '9000000' }]);
    mockGetEpochSealing.mockResolvedValueOnce(epochResult(9999));

    const req = createMockRequest(
      'GET',
      `/api/v1/consensus/sealing-accountability?epoch=9999&masternode=${MN_A.toUpperCase().replace('0X', '0x')}`,
      { headers: readHeaders },
    );
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.masternodes).toHaveLength(1);
    expect(data.data.masternodes[0].address).toBe(MN_A);
  });

  it('rejects invalid epoch and masternode params', async () => {
    const bad1 = createMockRequest('GET', '/api/v1/consensus/sealing-accountability?epoch=abc', { headers: readHeaders });
    expect((await GET(bad1)).status).toBe(400);

    const bad2 = createMockRequest('GET', '/api/v1/consensus/sealing-accountability?epoch=-5', { headers: readHeaders });
    expect((await GET(bad2)).status).toBe(400);

    const bad3 = createMockRequest('GET', '/api/v1/consensus/sealing-accountability?epoch=1&masternode=not-an-address', { headers: readHeaders });
    expect((await GET(bad3)).status).toBe(400);
  });

  it('rejects future epochs', async () => {
    mockQuery.mockResolvedValueOnce([{ max_number: '9000000' }]); // current epoch 10000

    const req = createMockRequest('GET', '/api/v1/consensus/sealing-accountability?epoch=10001', { headers: readHeaders });
    const res = await GET(req);
    expect(res.status).toBe(400);
  });

  it('degrades gracefully (200 + unavailable status) when RPC fails', async () => {
    mockQuery.mockResolvedValueOnce([{ max_number: '9000000' }]);
    mockGetEpochSealing.mockResolvedValueOnce(epochResult(9999, 'unavailable'));

    const req = createMockRequest('GET', '/api/v1/consensus/sealing-accountability?epoch=9999', { headers: readHeaders });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.status).toBe('unavailable');
  });

  it('rejects requests presenting an invalid bearer token', async () => {
    // Dashboard reads (no Authorization header) are public by design
    // (isDashboardReadRequest), but a presented token must validate.
    const req = createMockRequest('GET', '/api/v1/consensus/sealing-accountability?epoch=1', {
      headers: { Authorization: 'Bearer wrong_key' },
    });
    const res = await GET(req);
    expect(res.status).toBe(401);
  });

  it('returns 500 on unexpected database errors', async () => {
    mockQuery.mockRejectedValueOnce(new Error('connection reset')); // current-epoch estimate
    mockGetEpochSealing.mockRejectedValueOnce(new Error('DB down'));

    const req = createMockRequest('GET', '/api/v1/consensus/sealing-accountability?epoch=9999', { headers: readHeaders });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(500);
    expect(data.error).toBeDefined();
  });
});
