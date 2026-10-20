import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db', () => ({ query: vi.fn() }));
vi.mock('@/lib/db/queries/reward-statement', () => ({
  blockAnchors: vi.fn(),
  blockTimes: vi.fn(),
  dailyPrices: vi.fn(),
  firstBlockAtOrAfter: vi.fn(),
}));

import {
  blockAnchors,
  blockTimes,
  dailyPrices,
  firstBlockAtOrAfter,
} from '@/lib/db/queries/reward-statement';
import {
  aggregateDaily,
  annotateRewardRows,
  applyDailyPrices,
  buildDailyRewardsCsv,
  dateRangeToEpochs,
  dayKey,
  nextDay,
  parseDateParam,
  resolveTimezone,
  StatementUnavailableError,
  zonedMidnightUtc,
} from '@/lib/reward-statement';
import { computeRewardTotals, EPOCH_LENGTH, EpochReward } from '@/lib/reward-ledger';

const MN = '0x1111111111111111111111111111111111111111';
const row = (epoch: number, wei = '10000000000000000000'): EpochReward => ({
  address: MN,
  epoch,
  checkpointBlock: epoch * EPOCH_LENGTH,
  rewardWei: wei,
  source: 'chain',
});

describe('timezone + date helpers (#1163)', () => {
  it('validates IANA names', () => {
    expect(resolveTimezone('Asia/Kolkata')).toBe('Asia/Kolkata');
    expect(resolveTimezone(null)).toBe('UTC');
    expect(resolveTimezone('Not/AZone')).toBeNull();
  });

  it('parses strict calendar dates', () => {
    expect(parseDateParam('2026-03-08')).toBe('2026-03-08');
    expect(parseDateParam('2026-02-30')).toBeNull();
    expect(parseDateParam('03/08/2026')).toBeNull();
    expect(nextDay('2026-12-31')).toBe('2027-01-01');
  });

  it('handles the New York spring-forward day (23h) correctly', () => {
    const start = zonedMidnightUtc('2026-03-08', 'America/New_York'); // EST, UTC-5
    const end = zonedMidnightUtc('2026-03-09', 'America/New_York'); // EDT, UTC-4
    expect(new Date(start).toISOString()).toBe('2026-03-08T05:00:00.000Z');
    expect(new Date(end).toISOString()).toBe('2026-03-09T04:00:00.000Z');
    expect((end - start) / 3_600_000).toBe(23);
    // 03:30Z on the 9th is still the 8th in New York (23:30 EDT).
    expect(dayKey(Date.parse('2026-03-09T03:30:00Z'), 'America/New_York')).toBe('2026-03-08');
    expect(dayKey(Date.parse('2026-03-09T04:00:00Z'), 'America/New_York')).toBe('2026-03-09');
  });

  it('handles the fall-back day (25h) and a half-hour zone', () => {
    const start = zonedMidnightUtc('2026-11-01', 'America/New_York');
    const end = zonedMidnightUtc('2026-11-02', 'America/New_York');
    expect((end - start) / 3_600_000).toBe(25);
    expect(new Date(zonedMidnightUtc('2026-01-01', 'Asia/Kolkata')).toISOString()).toBe(
      '2025-12-31T18:30:00.000Z',
    );
  });
});

describe('applyDailyPrices (#1163)', () => {
  const tz = 'UTC';
  const t = (iso: string) => Date.parse(iso);

  it('uses the reward-day price and marks provenance', () => {
    const rows = [row(1), row(2)];
    const times = new Map([
      [rows[0]!.checkpointBlock, t('2026-01-01T10:00:00Z')],
      [rows[1]!.checkpointBlock, t('2026-01-02T10:00:00Z')],
    ]);
    const prices = new Map([
      ['2026-01-01', { priceUsd: 0.05, source: 'coingecko' }],
      ['2026-01-02', { priceUsd: 0.06, source: 'coingecko' }],
    ]);
    const out = applyDailyPrices(rows, times, prices, tz, { priceUsd: 0.99, source: 'env' });
    expect(out.map((r) => [r.rewardDay, r.priceUsd, r.priceSource])).toEqual([
      ['2026-01-01', 0.05, 'daily:coingecko'],
      ['2026-01-02', 0.06, 'daily:coingecko'],
    ]);
    // Totals value each row at its own day price: 10*0.05 + 10*0.06
    expect(computeRewardTotals(out, 0.99).totalRewardUsd).toBe('1.10');
  });

  it('falls back to spot for a day with no price row and marks it', () => {
    const r = row(1);
    const times = new Map([[r.checkpointBlock, t('2026-01-05T10:00:00Z')]]);
    const [out] = applyDailyPrices([r], times, new Map(), tz, { priceUsd: 0.1, source: 'coingecko' });
    expect(out).toMatchObject({ rewardDay: '2026-01-05', priceUsd: 0.1, priceSource: 'spot:coingecko' });
  });

  it('reports price unavailable when neither daily nor spot exists', () => {
    const [out] = applyDailyPrices([row(1)], new Map(), new Map(), tz, { priceUsd: null, source: null });
    expect(out).toMatchObject({ rewardDay: null, priceUsd: null, priceSource: 'unavailable' });
    expect(computeRewardTotals([out!], null).totalRewardUsd).toBeNull();
  });
});

describe('aggregateDaily (#1163)', () => {
  it('daily wei/epoch sums equal the per-row sums and CSV carries a matching TOTAL', () => {
    const rows = applyDailyPrices(
      [row(1, '10000000000000000000'), row(2, '20000000000000000000'), row(3, '5000000000000000000')],
      new Map([
        [1 * EPOCH_LENGTH, Date.parse('2026-01-01T01:00:00Z')],
        [2 * EPOCH_LENGTH, Date.parse('2026-01-01T23:00:00Z')],
        [3 * EPOCH_LENGTH, Date.parse('2026-01-02T00:30:00Z')],
      ]),
      new Map([['2026-01-01', { priceUsd: 0.1, source: 'coingecko' }]]),
      'UTC',
      { priceUsd: 0.2, source: 'env' },
    );
    const daily = aggregateDaily(rows);
    expect(daily.map((d) => [d.day, d.epochCount, d.rewardWei, d.priceSource])).toEqual([
      ['2026-01-01', 2, '30000000000000000000', 'daily:coingecko'],
      ['2026-01-02', 1, '5000000000000000000', 'spot:env'],
    ]);
    const totals = computeRewardTotals(rows, 0.2);
    expect(daily.reduce((s, d) => s + BigInt(d.rewardWei), 0n).toString()).toBe(totals.totalRewardWei);
    expect(daily.reduce((s, d) => s + d.epochCount, 0)).toBe(totals.epochCount);

    const csv = buildDailyRewardsCsv(daily).split('\r\n').filter(Boolean);
    expect(csv[0]).toBe('address,day,epochs,reward_wei,reward_xdc,price_usd,reward_usd,price_source');
    expect(csv[3]).toBe('TOTAL,,3,35000000000000000000,35,,4.00,');
  });
});

describe('date range to epochs and annotate (#1163)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('maps a local date range onto checkpoint epochs', async () => {
    vi.mocked(blockAnchors).mockResolvedValue({
      first: { number: 0, ts: Date.parse('2025-01-01T00:00:00Z') },
      last: { number: 9_000_000, ts: Date.parse('2027-01-01T00:00:00Z') },
    });
    // Start = block 1800, end (exclusive) = block 5401: checkpoints 1800..5400 = epochs 2..6
    vi.mocked(firstBlockAtOrAfter).mockResolvedValueOnce(1800).mockResolvedValueOnce(5401);
    const r = await dateRangeToEpochs({ from: '2026-01-01', to: '2026-01-31', tz: 'Asia/Kolkata' });
    expect(r).toEqual({ sinceEpoch: 2, untilEpoch: 6, mapping: 'indexed' });
    expect(vi.mocked(firstBlockAtOrAfter).mock.calls[0]![2]).toBe('2025-12-31T18:30:00.000Z');
  });

  it('estimates outside the indexed range and flags it; fails without any anchors', async () => {
    vi.mocked(blockAnchors).mockResolvedValue({
      first: { number: 1_000_000, ts: Date.parse('2026-01-01T00:00:00Z') },
      last: { number: 2_000_000, ts: Date.parse('2026-02-01T00:00:00Z') },
    });
    const r = await dateRangeToEpochs({ from: '2025-12-31', tz: 'UTC' });
    expect(r.mapping).toBe('estimated');
    expect(r.sinceEpoch).toBe(Math.ceil((1_000_000 - 43_200) / EPOCH_LENGTH)); // 1 day = 43200 blocks

    vi.mocked(blockAnchors).mockResolvedValue(null);
    await expect(dateRangeToEpochs({ from: '2026-01-01', tz: 'UTC' })).rejects.toBeInstanceOf(
      StatementUnavailableError,
    );
  });

  it('annotate degrades to spot when the DB reads fail', async () => {
    vi.mocked(blockTimes).mockRejectedValue(new Error('db down'));
    const out = await annotateRewardRows([row(1)], {
      tz: 'UTC',
      quote: { priceUsd: 0.1, source: 'env', fetchedAt: null },
    });
    expect(out[0]).toMatchObject({ priceUsd: 0.1, priceSource: 'spot:env' });
    expect(dailyPrices).not.toHaveBeenCalled();
  });
});
