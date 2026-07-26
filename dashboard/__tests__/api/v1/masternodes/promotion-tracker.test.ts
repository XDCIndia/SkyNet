import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createMockRequest } from '@/lib/test-utils';

vi.mock('@/lib/masternode', () => ({
  fetchMasternodeData: vi.fn(),
  weiToXDC: (wei: bigint | string) => String(wei),
}));

import { fetchMasternodeData } from '@/lib/masternode';

const fetchMasternodeDataMock = fetchMasternodeData as unknown as ReturnType<typeof vi.fn>;

function mn(n: number, stake: string) {
  const hex = n.toString(16).padStart(40, '0');
  return { address: `0x${hex}`, xdcAddress: `xdc${hex}`, status: 'active', stake };
}

function masternodeData() {
  return {
    epoch: 1,
    round: 0,
    blockNumber: 810,
    masternodes: [mn(1, '1,000.00'), mn(2, '900.00')],
    standbynodes: [{ ...mn(3, '800.00'), status: 'standby' }],
    penalized: [],
    totalStaked: 2700n,
    nakamotoCoefficient: 1,
  };
}

async function importRoute() {
  return import('@/app/api/v1/masternodes/promotion-tracker/route');
}

describe('GET /api/v1/masternodes/promotion-tracker', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    // Sealing scan RPC fails by default — payload must still succeed.
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 502 }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns ranked candidates with cutoff metadata', async () => {
    fetchMasternodeDataMock.mockResolvedValue(masternodeData());
    const { GET } = await importRoute();

    const res = await GET(createMockRequest('GET', '/api/v1/masternodes/promotion-tracker'));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.data.status).toBe('ok');
    expect(json.data.candidateCount).toBe(3);
    expect(json.data.cutoff.stakeXdc).toBe(0); // fewer candidates than 108
    expect(json.data.sealingScan.available).toBe(false);
    // All candidates rank inside the (unfilled) set → promotable next epoch
    const standby = json.data.candidates.find((c: any) => c.tier === 'standby');
    expect(standby.rank).toBe(3);
    expect(standby.estBlocksToPromotion).toBe(90);
    expect(json.data.nextEpoch.blocksRemaining).toBe(90);
  });

  it('computes gap-to-promotion when a cutoff exists', async () => {
    // 109 candidates: rank 108 is the cutoff at stake 3, rank 109 needs 2 XDC
    const data = masternodeData();
    data.masternodes = Array.from({ length: 108 }, (_, i) =>
      mn(i + 1, (110 - i).toFixed(2))
    );
    data.standbynodes = [{ ...mn(200, '1.00'), status: 'standby' }];
    fetchMasternodeDataMock.mockResolvedValue(data);
    const { GET } = await importRoute();

    const res = await GET(createMockRequest('GET', '/api/v1/masternodes/promotion-tracker'));
    const json = await res.json();

    expect(json.data.cutoff.stakeXdc).toBe(3);
    const standby = json.data.candidates.find((c: any) => c.tier === 'standby');
    expect(standby.rank).toBe(109);
    expect(standby.votesToPromoteXdc).toBe(2);
    expect(standby.estBlocksToPromotion).toBeNull(); // stake-gated
    const cutoffNode = json.data.candidates.find((c: any) => c.rank === 108);
    expect(cutoffNode.votesBufferAboveCutoffXdc).toBe(0);
  });

  it('degrades to status unavailable (not 500) when RPC fails with no cache', async () => {
    fetchMasternodeDataMock.mockRejectedValue(new Error('RPC error: 502'));
    const { GET } = await importRoute();

    const res = await GET(createMockRequest('GET', '/api/v1/masternodes/promotion-tracker'));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.data.status).toBe('unavailable');
    expect(json.data.reason).toBeTruthy();
  });

  it('serves stale cached data when RPC fails after a successful fetch', async () => {
    const { GET } = await importRoute();

    fetchMasternodeDataMock.mockResolvedValue(masternodeData());
    const first = await GET(createMockRequest('GET', '/api/v1/masternodes/promotion-tracker'));
    expect((await first.json()).data.status).toBe('ok');

    fetchMasternodeDataMock.mockRejectedValue(new Error('RPC error: 403'));
    const second = await GET(createMockRequest('GET', '/api/v1/masternodes/promotion-tracker'));
    const json = await second.json();

    expect(second.status).toBe(200);
    expect(json.data.status).toBe('stale');
    expect(json.data.cachedAt).toBeTruthy();
    expect(json.data.candidates.length).toBeGreaterThan(0);
  });
});
