import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/masternodes/[address]/rewards/route';
import { createMockRequest } from '@/lib/test-utils';
import {
  EPOCH_LENGTH,
  EpochReward,
  getXdcPriceQuote,
  iterateEpochRewards,
} from '@/lib/reward-ledger';

vi.mock('@/lib/reward-ledger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/reward-ledger')>();
  return {
    ...actual,
    getXdcPriceQuote: vi.fn(),
    iterateEpochRewards: vi.fn(),
  };
});

const mockPrice = vi.mocked(getXdcPriceQuote);
const mockIterate = vi.mocked(iterateEpochRewards);

const MN_A = '0x1111111111111111111111111111111111111111';

function makeRow(overrides: Partial<EpochReward> = {}): EpochReward {
  return {
    address: MN_A,
    epoch: 12000,
    checkpointBlock: 12000 * EPOCH_LENGTH,
    rewardWei: '83000000000000000000', // 83 XDC
    expectedRewardWei: '100000000000000000000',
    source: 'chain',
    recordedAt: '2026-07-01T00:00:00.000Z',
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

describe('GET /api/v1/masternodes/[address]/rewards — range-scoped exports (#738)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrice.mockResolvedValue({ priceUsd: 0.1, source: 'env', fetchedAt: '2026-07-26T00:00:00.000Z' });
    mockIterate.mockReturnValue(rows([]));
  });

  it('streams a CSV export scoped to sinceEpoch/untilEpoch matching the ledger rows', async () => {
    const ledgerRows = [
      makeRow({ epoch: 100, checkpointBlock: 100 * EPOCH_LENGTH, rewardWei: '83000000000000000000' }),
      makeRow({ epoch: 101, checkpointBlock: 101 * EPOCH_LENGTH, rewardWei: '17000000000000000000' }),
    ];
    mockIterate.mockReturnValue(rows(ledgerRows));

    const res = await callGet(
      `/api/v1/masternodes/${MN_A}/rewards?format=csv&live=0&sinceEpoch=100&untilEpoch=200`,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/csv');
    expect(res.headers.get('Content-Disposition')).toContain('xdc-rewards-0x11111111-e100-200.csv');
    expect(mockIterate).toHaveBeenCalledWith(MN_A, 500, { sinceEpoch: 100, untilEpoch: 200 });

    const csv = await res.text();
    const lines = csv.split('\r\n').filter(Boolean);
    expect(lines[0]).toBe(
      'address,epoch,checkpoint_block,reward_wei,reward_xdc,reward_usd,expected_wei,shortfall_pct,source,recorded_at',
    );
    // Every exported row is present, then a bigint-exact TOTAL row.
    expect(lines[1]).toContain('100,90000,83000000000000000000,83,8.30');
    expect(lines[2]).toContain('101,90900,17000000000000000000,17,1.70');
    expect(lines[3]).toBe('TOTAL,,,100000000000000000000,100,10.00,,,2 epochs,epochs 100-101');
  });

  it('exports an open-ended range (untilEpoch only)', async () => {
    const res = await callGet(
      `/api/v1/masternodes/${MN_A}/rewards?format=csv&live=0&untilEpoch=500`,
    );

    expect(res.status).toBe(200);
    expect(mockIterate).toHaveBeenCalledWith(MN_A, 500, { sinceEpoch: undefined, untilEpoch: 500 });
  });

  it('builds a PDF statement over the same epoch range as the CSV', async () => {
    mockIterate.mockReturnValue(rows([makeRow({ epoch: 100, checkpointBlock: 100 * EPOCH_LENGTH })]));

    const res = await callGet(
      `/api/v1/masternodes/${MN_A}/rewards?format=pdf&live=0&sinceEpoch=100&untilEpoch=200`,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/pdf');
    expect(res.headers.get('Content-Disposition')).toContain('xdc-rewards-0x11111111-e100-200.pdf');
    expect(mockIterate).toHaveBeenCalledWith(MN_A, 500, { sinceEpoch: 100, untilEpoch: 200 });

    const text = Buffer.from(await res.arrayBuffer()).toString('latin1');
    expect(text.startsWith('%PDF-1.4')).toBe(true);
    expect(text).toContain(`Masternode ${MN_A} \\(epochs 100-200\\)`);
    expect(text).toContain('TOTAL  1 epochs  83 XDC  $8.30');
  });

  it('keeps the unscoped export behavior when no range is given', async () => {
    const res = await callGet(`/api/v1/masternodes/${MN_A}/rewards?format=csv&live=0`);

    expect(res.status).toBe(200);
    expect(mockIterate).toHaveBeenCalledWith(MN_A, 500, {
      sinceEpoch: undefined,
      untilEpoch: undefined,
    });
    expect(res.headers.get('Content-Disposition')).toContain('xdc-rewards-0x11111111.csv');
  });

  it('rejects invalid epoch filters on exports', async () => {
    const res = await callGet(
      `/api/v1/masternodes/${MN_A}/rewards?format=csv&live=0&sinceEpoch=-1`,
    );
    expect(res.status).toBe(400);
    expect(mockIterate).not.toHaveBeenCalled();
  });
});
