import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/validators/leaderboard/route';
import { createMockRequest } from '@/lib/test-utils';
import { fetchMasternodeData } from '@/lib/masternode';
import { scoreValidators } from '@/services/scoring-engine';

vi.mock('@/lib/masternode', () => ({
  fetchMasternodeData: vi.fn(),
  weiToXDC: (wei: bigint) => (Number(wei) / 1e18).toFixed(2),
}));

vi.mock('@/services/scoring-engine', () => ({
  scoreValidators: vi.fn(),
}));

const mockFetch = vi.mocked(fetchMasternodeData);
const mockScore = vi.mocked(scoreValidators);

const MN_A = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const MN_B = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const MN_C = '0xcccccccccccccccccccccccccccccccccccccccc';

function masternodeData() {
  return {
    epoch: 12451,
    round: 2,
    blockNumber: 11205900,
    masternodes: [
      { address: MN_A, xdcAddress: 'xdc' + MN_A.slice(2), status: 'active' as const, stake: '10,000,000.00' },
    ],
    standbynodes: [
      { address: MN_B, xdcAddress: 'xdc' + MN_B.slice(2), status: 'standby' as const, stake: '5,000,000.00' },
    ],
    penalized: [
      { address: MN_C, xdcAddress: 'xdc' + MN_C.slice(2), status: 'penalized' as const, stake: '1,000,000.00' },
    ],
    totalStaked: 16000000n * 10n ** 18n,
    nakamotoCoefficient: 1,
  };
}

function request(url = '/api/v1/validators/leaderboard') {
  return createMockRequest('GET', url);
}

describe('GET /api/v1/validators/leaderboard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockResolvedValue(masternodeData() as any);
    mockScore.mockResolvedValue(new Map([
      [MN_A, {
        address: MN_A,
        nodeId: 'node-1',
        syncScore: 1,
        peerScore: 1,
        uptimeScore: 1,
        resourceScore: 0.7,
        composite: 0.955,
        grade: 'A',
      }],
    ]) as any);
  });

  it('merges on-chain masternode data with scoring engine grades', async () => {
    const res = await GET(request());
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.scoringAvailable).toBe(true);
    expect(data.data.epoch).toBe(12451);
    expect(data.data.blockNumber).toBe(11205900);
    expect(data.data.totalStaked).toBe('16000000.00');

    const active = data.data.masternodes[0];
    expect(active.address).toBe(MN_A);
    expect(active.rank).toBe(1);
    expect(active.performance.grade).toBe('A');
    expect(active.performance.score).toBeCloseTo(0.955);
    expect(active.performance.nodeId).toBe('node-1');
  });

  it('scores every on-chain address through the scoring engine', async () => {
    await GET(request());

    expect(mockScore).toHaveBeenCalledTimes(1);
    const [addresses, network] = mockScore.mock.calls[0]!;
    expect(addresses).toEqual([MN_A, MN_B, MN_C]);
    expect(network).toBe('mainnet');
  });

  it('marks untracked validators with performance: null and keeps ranks sequential', async () => {
    const res = await GET(request());
    const data = await res.json();

    expect(data.data.standbynodes[0].rank).toBe(2);
    expect(data.data.standbynodes[0].performance).toBeNull();
    expect(data.data.penalized[0].rank).toBe(3);
    expect(data.data.penalized[0].performance).toBeNull();
  });

  it('degrades to on-chain data when the scoring engine fails', async () => {
    mockScore.mockRejectedValue(new Error('db down'));

    const res = await GET(request());
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.scoringAvailable).toBe(false);
    expect(data.data.masternodes[0].performance).toBeNull();
    expect(data.data.masternodes).toHaveLength(1);
  });

  it('honours the network query param', async () => {
    await GET(request('/api/v1/validators/leaderboard?network=apothem'));

    expect(mockFetch).toHaveBeenCalledWith(undefined, 'apothem');
    expect(mockScore).toHaveBeenCalledWith(expect.any(Array), 'apothem');
  });

  it('returns 500 when on-chain data cannot be fetched', async () => {
    mockFetch.mockRejectedValue(new Error('RPC error: 502'));

    const res = await GET(request());
    const data = await res.json();

    expect(res.status).toBe(500);
    expect(data.success).toBe(false);
  });
});
