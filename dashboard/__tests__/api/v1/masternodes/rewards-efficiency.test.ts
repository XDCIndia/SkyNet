import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/masternodes/[address]/rewards/efficiency/route';
import { createMockRequest } from '@/lib/test-utils';
import {
  EPOCH_LENGTH,
  EpochReward,
  iterateEpochRewards,
  listEpochRewards,
  syncRewardsFromChain,
} from '@/lib/reward-ledger';

vi.mock('@/lib/reward-ledger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/reward-ledger')>();
  return {
    ...actual,
    iterateEpochRewards: vi.fn(),
    listEpochRewards: vi.fn(),
    syncRewardsFromChain: vi.fn(),
  };
});

const mockIterate = vi.mocked(iterateEpochRewards);
const mockList = vi.mocked(listEpochRewards);
const mockSync = vi.mocked(syncRewardsFromChain);

const MN_A = '0x1111111111111111111111111111111111111111';

function makeRow(overrides: Partial<EpochReward> = {}): EpochReward {
  return {
    address: MN_A,
    epoch: 12000,
    checkpointBlock: 12000 * EPOCH_LENGTH,
    rewardWei: '100000000000000000000',
    expectedRewardWei: '100000000000000000000',
    source: 'chain',
    ...overrides,
  };
}

function rows(rows: EpochReward[]) {
  return (async function* () {
    for (const row of rows) yield row;
  })();
}

function callGet(url: string, address: string = MN_A) {
  return GET(createMockRequest('GET', url), { params: Promise.resolve({ address }) });
}

describe('GET /api/v1/masternodes/[address]/rewards/efficiency', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSync.mockResolvedValue({
      address: MN_A,
      currentEpoch: 12000,
      rewards: [],
      shortfalls: [],
      persisted: true,
    });
    mockList.mockResolvedValue({ rewards: [], total: 0 });
    mockIterate.mockReturnValue(rows([]));
  });

  it('returns realized, theoretical and loss attribution per masternode', async () => {
    mockIterate.mockReturnValue(
      rows([
        makeRow({ epoch: 1 }),
        makeRow({ epoch: 2, rewardWei: '50000000000000000000' }), // 50 missed-sig
        makeRow({ epoch: 3, rewardWei: '0' }), // 100 downtime
      ]),
    );

    const res = await callGet(`/api/v1/masternodes/${MN_A}/rewards/efficiency`);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.address).toBe(MN_A);
    expect(data.data.realizedWei).toBe('150000000000000000000');
    expect(data.data.theoreticalWei).toBe('300000000000000000000');
    expect(data.data.efficiencyPct).toBe(50);
    expect(data.data.loss.missedSignaturesWei).toBe('50000000000000000000');
    expect(data.data.loss.downtimeWei).toBe('100000000000000000000');
    expect(data.data.loss.missedSignatureEpochs).toBe(1);
    expect(data.data.loss.downtimeEpochs).toBe(1);
    expect(data.data.evaluatedEpochs).toBe(3);
    expect(data.data.chainAvailable).toBe(true);
    expect(data.data.persisted).toBe(true);
  });

  it('scores a masternode with no missed signatures and no downtime at 100%', async () => {
    mockIterate.mockReturnValue(
      rows([makeRow({ epoch: 1 }), makeRow({ epoch: 2 }), makeRow({ epoch: 3 })]),
    );

    const res = await callGet(`/api/v1/masternodes/${MN_A}/rewards/efficiency`);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.efficiencyPct).toBe(100);
    expect(data.data.loss.totalWei).toBe('0');
  });

  it('scopes the score to sinceEpoch/untilEpoch and forwards the range to the ledger', async () => {
    const res = await callGet(
      `/api/v1/masternodes/${MN_A}/rewards/efficiency?sinceEpoch=100&untilEpoch=200`,
    );

    expect(res.status).toBe(200);
    expect(mockIterate).toHaveBeenCalledWith(MN_A, 500, { sinceEpoch: 100, untilEpoch: 200 });
  });

  it('rejects invalid addresses and epoch filters', async () => {
    const badAddress = await callGet(
      '/api/v1/masternodes/not-an-address/rewards/efficiency',
      'not-an-address',
    );
    expect(badAddress.status).toBe(400);

    const badRange = await callGet(
      `/api/v1/masternodes/${MN_A}/rewards/efficiency?sinceEpoch=-5`,
    );
    expect(badRange.status).toBe(400);

    const junkRange = await callGet(
      `/api/v1/masternodes/${MN_A}/rewards/efficiency?untilEpoch=abc`,
    );
    expect(junkRange.status).toBe(400);
  });

  it('rejects requests presenting an invalid bearer token', async () => {
    const res = await GET(
      createMockRequest('GET', `/api/v1/masternodes/${MN_A}/rewards/efficiency`, {
        headers: { Authorization: 'Bearer wrong-key' },
      }),
      { params: Promise.resolve({ address: MN_A }) },
    );
    expect(res.status).toBe(401);
  });

  it('skips the chain sync when live=0', async () => {
    const res = await callGet(`/api/v1/masternodes/${MN_A}/rewards/efficiency?live=0`);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(mockSync).not.toHaveBeenCalled();
    expect(data.data.chainAvailable).toBe(false);
  });

  it('degrades to recorded data when the RPC is unavailable', async () => {
    mockSync.mockRejectedValue(new Error('RPC error: 502'));
    mockIterate.mockReturnValue(rows([makeRow({ epoch: 1 })]));

    const res = await callGet(`/api/v1/masternodes/${MN_A}/rewards/efficiency`);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.chainAvailable).toBe(false);
    expect(data.data.efficiencyPct).toBe(100);
  });

  it('falls back to chain rows (range-filtered) when migration 117/151 is missing', async () => {
    mockList.mockResolvedValue(null); // persistence probe: table missing
    mockSync.mockResolvedValue({
      address: MN_A,
      currentEpoch: 3,
      rewards: [
        makeRow({ epoch: 1 }),
        makeRow({ epoch: 2, rewardWei: '0' }),
        makeRow({ epoch: 3 }),
      ],
      shortfalls: [],
      persisted: false,
    });

    const res = await callGet(
      `/api/v1/masternodes/${MN_A}/rewards/efficiency?sinceEpoch=2`,
    );
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.persisted).toBe(false);
    expect(mockIterate).not.toHaveBeenCalled();
    // Epoch 1 filtered out by sinceEpoch=2; epochs 2 (downtime) + 3 (full) scored.
    expect(data.data.evaluatedEpochs).toBe(2);
    expect(data.data.efficiencyPct).toBe(50);
    expect(data.data.loss.downtimeEpochs).toBe(1);
  });
});
