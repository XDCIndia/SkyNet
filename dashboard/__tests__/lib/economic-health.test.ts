import { describe, it, expect } from 'vitest';
import {
  buildEconomicHealthReport,
  computeSlashingRisk,
  computeStakeEfficiency,
  estimateMissedBlockCost,
  forecastRewards,
  getEconomicHealthGrade,
  getSlashingRiskLevel,
  EPOCHS_PER_DAY,
} from '@/lib/economic-health';
import { findValidatorInfo, parseStakeXdc, type MasternodeData } from '@/lib/masternode';
import { EPOCH_LENGTH, EpochReward } from '@/lib/reward-ledger';

const MN_A = '0x1111111111111111111111111111111111111111';
const XDC100 = '100000000000000000000'; // 100 XDC in wei

function makeRow(overrides: Partial<EpochReward> = {}): EpochReward {
  return {
    address: MN_A,
    epoch: 12000,
    checkpointBlock: 12000 * EPOCH_LENGTH,
    rewardWei: XDC100,
    expectedRewardWei: XDC100,
    source: 'chain',
    ...overrides,
  };
}

function makeRows(count: number, startEpoch = 12000 - count + 1): EpochReward[] {
  return Array.from({ length: count }, (_, i) => makeRow({ epoch: startEpoch + i }));
}

describe('economic-health: forecastRewards', () => {
  it('projects the trailing mean to day/week/month/year (bigint-exact)', () => {
    const forecast = forecastRewards(makeRows(30), { priceUsd: 0.05 });

    expect(forecast).not.toBeNull();
    expect(forecast!.windowEpochs).toBe(30);
    expect(forecast!.meanRewardPerEpochWei).toBe(XDC100);
    expect(forecast!.meanRewardPerEpochXdc).toBe('100');
    expect(forecast!.perDayWei).toBe((100n * 10n ** 18n * BigInt(EPOCHS_PER_DAY)).toString());
    expect(forecast!.perDayXdc).toBe('4800');
    expect(forecast!.perDayUsd).toBe('240.00');
    expect(forecast!.perWeekXdc).toBe('33600');
    expect(forecast!.perMonthXdc).toBe('144000');
    expect(forecast!.perYearXdc).toBe('1752000');
    expect(forecast!.perYearUsd).toBe('87600.00');
    expect(forecast!.firstEpoch).toBe(12000 - 29);
    expect(forecast!.lastEpoch).toBe(12000);
  });

  it('computes annualized yield against the on-chain stake', () => {
    const forecast = forecastRewards(makeRows(10), { stakeXdc: 10_000_000 });
    // 1,752,000 / 10,000,000 * 100 = 17.52
    expect(forecast!.annualizedYieldPct).toBe(17.52);
  });

  it('leaves yield null when the stake is unknown or zero', () => {
    expect(forecastRewards(makeRows(5))!.annualizedYieldPct).toBeNull();
    expect(forecastRewards(makeRows(5), { stakeXdc: 0 })!.annualizedYieldPct).toBeNull();
  });

  it('uses only the most recent windowEpochs rows (any input order)', () => {
    const rows = [
      ...makeRows(30), // recent: 100 XDC each
      makeRow({ epoch: 1, rewardWei: '900000000000000000000' }), // old outlier: 900 XDC
    ].reverse();
    const forecast = forecastRewards(rows, { windowEpochs: 30 });
    expect(forecast!.meanRewardPerEpochXdc).toBe('100');
  });

  it('truncates the mean (no rounding up) and skips hostile rows', () => {
    const forecast = forecastRewards([
      makeRow({ epoch: 1, rewardWei: '1' }),
      makeRow({ epoch: 2, rewardWei: '2' }),
      makeRow({ epoch: 3, rewardWei: 'not-a-number' }),
    ]);
    expect(forecast!.windowEpochs).toBe(2);
    expect(forecast!.meanRewardPerEpochWei).toBe('1'); // (1+2)/2 truncated
  });

  it('returns null without parseable rows', () => {
    expect(forecastRewards([])).toBeNull();
    expect(forecastRewards([makeRow({ rewardWei: 'junk' })])).toBeNull();
  });
});

describe('economic-health: computeSlashingRisk', () => {
  const clean = {
    status: 'active' as const,
    penaltyEvents: 0,
    rewardShortfalls: 0,
    zeroRewardEpochs: 0,
    efficiencyPct: 100,
  };

  it('scores a clean active validator at 0 (low)', () => {
    const risk = computeSlashingRisk(clean);
    expect(risk.score).toBe(0);
    expect(risk.level).toBe('low');
    expect(risk.reasons).toHaveLength(0);
  });

  it('treats being currently penalized as the dominant signal (high)', () => {
    const risk = computeSlashingRisk({ ...clean, status: 'penalized' });
    expect(risk.score).toBe(50);
    expect(risk.level).toBe('high');
    expect(risk.reasons[0]).toMatch(/penalized set right now/);
  });

  it('accumulates penalty events, shortfalls, downtime and poor efficiency', () => {
    const risk = computeSlashingRisk({
      status: 'active',
      penaltyEvents: 2, // +30
      rewardShortfalls: 3, // +15
      zeroRewardEpochs: 2, // +10
      efficiencyPct: 60, // +10
    });
    expect(risk.score).toBe(65);
    expect(risk.level).toBe('high');
    expect(risk.reasons).toHaveLength(4);
  });

  it('caps the score at 100 and marks it critical', () => {
    const risk = computeSlashingRisk({
      status: 'penalized', // +50
      penaltyEvents: 5, // +45 (capped)
      rewardShortfalls: 10, // +25 (capped)
      zeroRewardEpochs: 10, // +25 (capped)
      efficiencyPct: 10, // +20
    });
    expect(risk.score).toBe(100);
    expect(risk.level).toBe('critical');
  });

  it('maps scores to levels at the documented thresholds', () => {
    expect(getSlashingRiskLevel(0)).toBe('low');
    expect(getSlashingRiskLevel(19)).toBe('low');
    expect(getSlashingRiskLevel(20)).toBe('moderate');
    expect(getSlashingRiskLevel(44)).toBe('moderate');
    expect(getSlashingRiskLevel(45)).toBe('high');
    expect(getSlashingRiskLevel(69)).toBe('high');
    expect(getSlashingRiskLevel(70)).toBe('critical');
  });
});

describe('economic-health: computeStakeEfficiency', () => {
  it('blends 70% efficiency + 30% yield-vs-target', () => {
    const s = computeStakeEfficiency({ efficiencyPct: 100, annualizedYieldPct: 10 });
    expect(s.score).toBe(100); // 100*0.7 + 100*0.3

    const half = computeStakeEfficiency({ efficiencyPct: 100, annualizedYieldPct: 5 });
    expect(half.score).toBe(85); // 100*0.7 + 50*0.3
  });

  it('renormalizes when only one component is known', () => {
    expect(computeStakeEfficiency({ efficiencyPct: 80, annualizedYieldPct: null }).score).toBe(80);
    expect(computeStakeEfficiency({ efficiencyPct: null, annualizedYieldPct: 10 }).score).toBe(100);
  });

  it('returns null when neither component is known', () => {
    expect(
      computeStakeEfficiency({ efficiencyPct: null, annualizedYieldPct: null }).score,
    ).toBeNull();
  });

  it('caps over-performance instead of exceeding 100', () => {
    const s = computeStakeEfficiency({ efficiencyPct: 120, annualizedYieldPct: 50 });
    expect(s.score).toBe(100);
  });
});

describe('economic-health: estimateMissedBlockCost', () => {
  it('prices downtime and partial epochs per event and in total', () => {
    const cost = estimateMissedBlockCost(
      [
        makeRow({ epoch: 1, rewardWei: '0' }), // 100 XDC downtime
        makeRow({ epoch: 2, rewardWei: '50000000000000000000' }), // 50 XDC missed sigs
        makeRow({ epoch: 3 }), // full
      ],
      0.05,
    );

    expect(cost.totalCostXdc).toBe('150');
    expect(cost.totalCostUsd).toBe('7.50');
    expect(cost.downtimeEpochs).toBe(1);
    expect(cost.missedSignatureEpochs).toBe(1);
    expect(cost.costPerDowntimeEpochXdc).toBe('100');
    expect(cost.costPerDowntimeEpochUsd).toBe('5.00');
    expect(cost.costPerMissedSignatureEpochXdc).toBe('50');
  });

  it('reports null per-event costs when nothing was missed', () => {
    const cost = estimateMissedBlockCost(makeRows(3));
    expect(cost.totalCostWei).toBe('0');
    expect(cost.costPerDowntimeEpochWei).toBeNull();
    expect(cost.costPerMissedSignatureEpochWei).toBeNull();
  });
});

describe('economic-health: buildEconomicHealthReport', () => {
  it('grades a perfect validator A at ~100', () => {
    const report = buildEconomicHealthReport({
      rows: makeRows(30),
      status: 'active',
      stakeXdc: 1_000_000,
      priceUsd: 0.05,
    });

    expect(report.slashingRisk.score).toBe(0);
    expect(report.slashingRisk.level).toBe('low');
    expect(report.stakeEfficiency.score).toBe(100); // eff 100 + yield 175.2% capped
    expect(report.healthScore).toBe(100);
    expect(report.grade).toBe('A');
    expect(report.forecast!.perYearXdc).toBe('1752000');
    expect(report.missedBlockCost.totalCostWei).toBe('0');
  });

  it('drops the grade when slashing risk and losses pile up', () => {
    const rows = [
      makeRow({ epoch: 1, rewardWei: '0' }),
      makeRow({ epoch: 2, rewardWei: '0' }),
      makeRow({ epoch: 3, rewardWei: '0' }),
    ];
    const report = buildEconomicHealthReport({
      rows,
      status: 'penalized',
      penaltyEvents: 3,
      rewardShortfalls: 3,
    });

    // risk: 50 + 45 + 15 + 15 + 20 = 100 → safety 0; efficiency 0 → score 0
    expect(report.slashingRisk.score).toBe(100);
    expect(report.healthScore).toBe(0);
    expect(report.grade).toBe('F');
    expect(report.missedBlockCost.downtimeEpochs).toBe(3);
  });

  it('returns a null score/grade without any reward history', () => {
    const report = buildEconomicHealthReport({ rows: [], status: null });
    expect(report.healthScore).toBeNull();
    expect(report.grade).toBeNull();
    expect(report.forecast).toBeNull();
    expect(report.stakeEfficiency.score).toBeNull();
    expect(report.slashingRisk.level).toBe('low');
  });

  it('maps health scores to grades', () => {
    expect(getEconomicHealthGrade(95)).toBe('A');
    expect(getEconomicHealthGrade(90)).toBe('A');
    expect(getEconomicHealthGrade(75)).toBe('B');
    expect(getEconomicHealthGrade(60)).toBe('C');
    expect(getEconomicHealthGrade(40)).toBe('D');
    expect(getEconomicHealthGrade(39.9)).toBe('F');
  });
});

describe('masternode: economic-health helpers', () => {
  it('parses locale-formatted stake strings', () => {
    expect(parseStakeXdc('10,000,000.00')).toBe(10_000_000);
    expect(parseStakeXdc('0')).toBe(0);
    expect(parseStakeXdc(undefined)).toBeNull();
    expect(parseStakeXdc('not-a-number')).toBeNull();
  });

  it('finds a validator across active/standby/penalized sets, 0x or xdc form', () => {
    const data: MasternodeData = {
      epoch: 12000,
      round: 1,
      blockNumber: 12000 * EPOCH_LENGTH,
      masternodes: [{ address: MN_A, xdcAddress: `xdc${MN_A.slice(2)}`, status: 'active' }],
      standbynodes: [
        { address: '0x2222222222222222222222222222222222222222', xdcAddress: 'xdc2222222222222222222222222222222222222222', status: 'standby' },
      ],
      penalized: [],
      totalStaked: 0n,
      nakamotoCoefficient: 0,
    };

    expect(findValidatorInfo(data, MN_A)?.status).toBe('active');
    expect(findValidatorInfo(data, `xdc${MN_A.slice(2)}`)?.status).toBe('active');
    expect(findValidatorInfo(data, MN_A.toUpperCase().replace('0X', '0x'))?.status).toBe('active');
    expect(findValidatorInfo(data, '0x2222222222222222222222222222222222222222')?.status).toBe('standby');
    expect(findValidatorInfo(data, '0x3333333333333333333333333333333333333333')).toBeNull();
  });
});
