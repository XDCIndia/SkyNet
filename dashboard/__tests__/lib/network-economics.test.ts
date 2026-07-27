/**
 * Unit tests for network fee/revenue economics + price overlay (issue #674).
 *
 * The economics math and CoinGecko parsing are pure; the market-chart fetch
 * is tested with an injected fetch implementation so no network access is
 * needed.
 */

import { describe, it, expect } from 'vitest';
import {
  alignPriceToSeries,
  buildDailyEconomicsReport,
  buildEpochEconomicsReport,
  epochForBlock,
  EPOCH_LENGTH,
  feesXdcFromGas,
  fetchXdcMarketChart,
  parseMarketChart,
  summarizeEconomics,
  weiToXdc,
  type EconomicsDay,
} from '@/lib/network-economics';

describe('weiToXdc (#674)', () => {
  it('converts whole XDC amounts', () => {
    expect(weiToXdc('1000000000000000000')).toBe(1);
    expect(weiToXdc('250000000000000000000')).toBe(250);
  });

  it('converts fractional amounts to 8 decimal places', () => {
    expect(weiToXdc('123456789000000000')).toBe(0.12345678);
    expect(weiToXdc('1')).toBe(0.00000000);
  });

  it('does not lose precision on sums above 2^53 wei', () => {
    // 12 345 678.90123456 XDC — Number(wei)/1e18 would drift.
    expect(weiToXdc('12345678901234560000000000')).toBe(12345678.90123456);
  });

  it('handles zero, padded and invalid input', () => {
    expect(weiToXdc('0')).toBe(0);
    expect(weiToXdc('0002000000000000000000')).toBe(2);
    expect(weiToXdc('not-a-number')).toBe(0);
  });
});

describe('epochForBlock / feesXdcFromGas (#674)', () => {
  it('maps blocks to XDPoS epochs', () => {
    expect(epochForBlock(0)).toBe(0);
    expect(epochForBlock(EPOCH_LENGTH - 1)).toBe(0);
    expect(epochForBlock(EPOCH_LENGTH)).toBe(1);
    expect(epochForBlock(2745)).toBe(3);
  });

  it('converts gas × gwei to XDC fees', () => {
    // 1M gas at 0.25 gwei = 0.00025 XDC.
    expect(feesXdcFromGas(1_000_000, 0.25)).toBeCloseTo(0.00025, 10);
  });
});

describe('buildDailyEconomicsReport (#674)', () => {
  const input = {
    days: [
      { day: '2026-07-01', blockCount: 43200, txCount: 1000, gasUsed: 2_000_000_000, firstBlock: 900, lastBlock: 44099 },
      { day: '2026-07-02', blockCount: 43200, txCount: 2000, gasUsed: 4_000_000_000, firstBlock: 44100, lastBlock: 87299 },
    ],
    rewardsByDay: [
      { day: '2026-07-01', rewardWei: '500000000000000000000' }, // 500 XDC
    ],
    avgGasPriceByDay: [
      { day: '2026-07-01', avgGasPriceGwei: 0.25 },
      { day: '2026-07-02', avgGasPriceGwei: 0.5 },
    ],
    priceByDay: [
      { day: '2026-07-01', priceUsd: 0.05 },
      { day: '2026-07-02', priceUsd: 0.1 },
    ],
    burnFraction: 0.2,
  };

  it('computes fees in XDC and USD per day', () => {
    const report = buildDailyEconomicsReport(input);
    expect(report).toHaveLength(2);

    const day1 = report[0]!;
    // 2e9 gas × 0.25 gwei = 0.5 XDC; × $0.05 = $0.025.
    expect(day1.feesXdc).toBeCloseTo(0.5, 8);
    expect(day1.feesUsd).toBeCloseTo(0.03, 2); // rounded to cents
    expect(day1.epochStart).toBe(1);
    expect(day1.epochEnd).toBe(48);

    const day2 = report[1]!;
    // 4e9 gas × 0.5 gwei = 2 XDC; × $0.10 = $0.20.
    expect(day2.feesXdc).toBeCloseTo(2, 8);
    expect(day2.feesUsd).toBeCloseTo(0.2, 2);
  });

  it('tracks rewards issued vs fees burned and net issuance', () => {
    const report = buildDailyEconomicsReport(input);
    const day1 = report[0]!;
    expect(day1.rewardsXdc).toBe(500);
    expect(day1.rewardsUsd).toBe(25);
    expect(day1.burnedXdc).toBeCloseTo(0.1, 8); // 20% of 0.5 XDC
    expect(day1.burnedUsd).toBeCloseTo(0.01, 2);
    expect(day1.netIssuanceXdc).toBeCloseTo(499.9, 8);

    const day2 = report[1]!;
    expect(day2.rewardsXdc).toBe(0); // no rewards attributed
    expect(day2.burnedXdc).toBeCloseTo(0.4, 8); // 20% of 2 XDC
    expect(day2.netIssuanceXdc).toBeCloseTo(-0.4, 8);
  });

  it('returns null fees when the gas price is unknown', () => {
    const report = buildDailyEconomicsReport({
      ...input,
      avgGasPriceByDay: [],
    });
    expect(report[0]!.feesXdc).toBeNull();
    expect(report[0]!.feesUsd).toBeNull();
    expect(report[0]!.burnedXdc).toBe(0);
  });

  it('returns null USD fields when the price is unknown', () => {
    const report = buildDailyEconomicsReport({ ...input, priceByDay: [] });
    expect(report[0]!.feesXdc).not.toBeNull();
    expect(report[0]!.feesUsd).toBeNull();
    expect(report[0]!.rewardsUsd).toBeNull();
    expect(report[0]!.priceUsd).toBeNull();
  });

  it('includes reward-only days and clamps the burn fraction', () => {
    const report = buildDailyEconomicsReport({
      days: [],
      rewardsByDay: [{ day: '2026-07-03', rewardWei: '1000000000000000000' }],
      avgGasPriceByDay: [],
      priceByDay: [],
      burnFraction: 5, // clamped to 1
    });
    expect(report).toHaveLength(1);
    expect(report[0]!.day).toBe('2026-07-03');
    expect(report[0]!.rewardsXdc).toBe(1);
    expect(report[0]!.blockCount).toBe(0);
  });
});

describe('summarizeEconomics (#674)', () => {
  const days: EconomicsDay[] = buildDailyEconomicsReport({
    days: [
      { day: '2026-07-01', blockCount: 10, txCount: 5, gasUsed: 1_000_000_000, firstBlock: 0, lastBlock: 9 },
      { day: '2026-07-02', blockCount: 10, txCount: 5, gasUsed: 3_000_000_000, firstBlock: 900, lastBlock: 909 },
    ],
    rewardsByDay: [{ day: '2026-07-01', rewardWei: '100000000000000000000' }],
    avgGasPriceByDay: [
      { day: '2026-07-01', avgGasPriceGwei: 1 },
      { day: '2026-07-02', avgGasPriceGwei: 1 },
    ],
    priceByDay: [{ day: '2026-07-02', priceUsd: 0.05 }],
    burnFraction: 0,
  });

  it('totals fees, rewards and net issuance', () => {
    const summary = summarizeEconomics(days);
    expect(summary.days).toBe(2);
    expect(summary.totalFeesXdc).toBeCloseTo(4, 8); // 1 + 3 XDC
    expect(summary.totalRewardsXdc).toBe(100);
    expect(summary.netIssuanceXdc).toBe(100);
    expect(summary.avgDailyFeesXdc).toBeCloseTo(2, 8);
  });

  it('keeps USD totals null when no day is priced, priced when any is', () => {
    const priced = summarizeEconomics(days);
    expect(priced.totalFeesUsd).toBeCloseTo(0.15, 2); // only day 2 priced: 3 × 0.05
    expect(priced.latestPriceUsd).toBe(0.05);

    const unpriced = summarizeEconomics(days.map((d) => ({ ...d, priceUsd: null, feesUsd: null })));
    expect(unpriced.totalFeesUsd).toBeNull();
    expect(unpriced.latestPriceUsd).toBeNull();
  });
});

describe('buildEpochEconomicsReport (#674)', () => {
  it('groups blocks by epoch and attaches rewards', () => {
    const report = buildEpochEconomicsReport({
      blocks: [
        { blockNumber: 0, gasUsed: 1_000_000, txCount: 1 },
        { blockNumber: 899, gasUsed: 1_000_000, txCount: 2 },
        { blockNumber: 900, gasUsed: 2_000_000, txCount: 3 },
      ],
      rewardsByEpoch: [{ epoch: 1, rewardWei: '90000000000000000000' }],
      avgGasPriceGwei: 1,
      burnFraction: 0.5,
    });

    expect(report).toHaveLength(2);
    expect(report[0]).toMatchObject({
      epoch: 0,
      checkpointBlock: 0,
      blockCount: 2,
      txCount: 3,
      gasUsed: 2_000_000,
      rewardsXdc: 0,
    });
    expect(report[0]!.feesXdc).toBeCloseTo(0.002, 8);
    expect(report[0]!.burnedXdc).toBeCloseTo(0.001, 8);

    expect(report[1]).toMatchObject({ epoch: 1, checkpointBlock: 900, blockCount: 1 });
    expect(report[1]!.rewardsXdc).toBe(90);
  });

  it('includes reward-only epochs and null fees without a gas price', () => {
    const report = buildEpochEconomicsReport({
      blocks: [],
      rewardsByEpoch: [{ epoch: 7, rewardWei: '1000000000000000000' }],
      avgGasPriceGwei: null,
      burnFraction: 0,
    });
    expect(report).toHaveLength(1);
    expect(report[0]!.epoch).toBe(7);
    expect(report[0]!.feesXdc).toBeNull();
    expect(report[0]!.rewardsXdc).toBe(1);
  });
});

describe('alignPriceToSeries (#674)', () => {
  const day = 24 * 60 * 60 * 1000;
  const t0 = Date.UTC(2026, 6, 1);
  const prices = [
    { time: t0, priceUsd: 0.05 },
    { time: t0 + day, priceUsd: 0.06 },
    { time: t0 + 2 * day, priceUsd: 0.07 },
  ];

  it('step-interpolates the latest price at or before each target', () => {
    const aligned = alignPriceToSeries(
      [t0, t0 + day / 2, t0 + day, t0 + 2 * day + 60_000],
      prices
    );
    expect(aligned).toEqual([0.05, 0.05, 0.06, 0.07]);
  });

  it('returns null for targets before the first price point', () => {
    expect(alignPriceToSeries([t0 - 1], prices)).toEqual([null]);
  });

  it('tolerates unsorted points and non-positive prices', () => {
    const messy = [prices[2]!, { time: t0 + day, priceUsd: -1 }, prices[0]!];
    expect(alignPriceToSeries([t0 + day], messy)).toEqual([0.05]);
  });

  it('returns null for every target when there are no usable prices', () => {
    expect(alignPriceToSeries([t0, t0 + day], [])).toEqual([null, null]);
  });
});

describe('parseMarketChart (#674)', () => {
  it('parses prices with optional market cap and volume', () => {
    const points = parseMarketChart({
      prices: [[1000, 0.05], [2000, 0.06]],
      market_caps: [[1000, 700_000_000], [2000, 710_000_000]],
      total_volumes: [[1000, 5_000_000]],
    });
    expect(points).toEqual([
      { time: 1000, priceUsd: 0.05, marketCapUsd: 700_000_000, volumeUsd: 5_000_000 },
      { time: 2000, priceUsd: 0.06, marketCapUsd: 710_000_000, volumeUsd: null },
    ]);
  });

  it('drops non-positive prices and sorts by time', () => {
    const points = parseMarketChart({
      prices: [[2000, 0.06], [1500, -0.5], [1000, 0.05]],
    });
    expect(points.map((p) => p.time)).toEqual([1000, 2000]);
  });

  it('rejects malformed payloads', () => {
    expect(() => parseMarketChart(null)).toThrow();
    expect(() => parseMarketChart({ unexpected: true })).toThrow();
  });
});

describe('fetchXdcMarketChart (#674)', () => {
  it('fetches and parses with an injected fetch implementation', async () => {
    const fetchImpl = async (url: string | URL | Request) => {
      expect(String(url)).toContain('coins/xdc-network/market_chart');
      expect(String(url)).toContain('days=30');
      return new Response(
        JSON.stringify({ prices: [[1000, 0.05]] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };
    const points = await fetchXdcMarketChart(30, { fetchImpl: fetchImpl as typeof fetch });
    expect(points).toHaveLength(1);
    expect(points[0]!.priceUsd).toBe(0.05);
  });

  it('throws on non-OK responses', async () => {
    const fetchImpl = async () => new Response('rate limited', { status: 429, statusText: 'Too Many Requests' });
    await expect(
      fetchXdcMarketChart(30, { fetchImpl: fetchImpl as typeof fetch })
    ).rejects.toThrow('429');
  });
});
