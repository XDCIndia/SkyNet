/**
 * Economic Health Layer (Issue #433)
 *
 * Per-validator economics monitoring built on the operator reward ledger
 * (Epic #477, migration 117/151), the reward efficiency score (Issue #738)
 * and the penalty radar (Issue #471). Combines four signals into one report:
 *
 *  - Reward forecasting: trailing-mean reward per epoch projected to
 *    day/week/month/year, plus an annualized yield when the validator's
 *    stake is known (from the masternode contract, lib/masternode.ts).
 *  - Slashing risk calculator: 0-100 risk score from the live penalized
 *    status, penalty transitions in the window, reward shortfalls and
 *    zero-reward (downtime) epochs, with human-readable reasons. High /
 *    critical levels are paged through the alert engine
 *    (fireSlashingRiskAlert) by the API route.
 *  - Stake-efficiency score: composite of realized-vs-theoretical
 *    efficiency (70%) and annualized yield vs a target APY (30%).
 *  - Missed-block cost estimator: what missed signatures and downtime
 *    epochs actually cost, in XDC and USD, per event and in total.
 *
 * The tax/export (CSV/PDF) acceptance item is served by the existing
 * ledger exporters (buildRewardsCsv / buildRewardsPdf); the API route
 * links them so this report stays a single entry point.
 *
 * XDPoS epochs are 900 blocks at ~2s block time → 48 epochs/day.
 * All wei math is bigint-exact; pure module — no I/O, fully unit-testable.
 */

import { computeRewardEfficiency } from './reward-efficiency';
import {
  rewardWeiToUsd,
  weiToXdcString,
  type EpochReward,
} from './reward-ledger';

/** XDPoS epoch cadence: 900 blocks × ~2s → 48 epochs per day. */
export const EPOCHS_PER_DAY = 48;

/** Default trailing window for forecasts and risk evaluation. */
export const DEFAULT_FORECAST_WINDOW_EPOCHS = 30;

/** Target annualized yield for a full stake-efficiency score. */
export const DEFAULT_TARGET_APY_PCT = 10;

// ---------------------------------------------------------------------------
// Reward forecasting
// ---------------------------------------------------------------------------

export interface RewardForecast {
  /** Epochs actually averaged (parseable reward rows in the window). */
  windowEpochs: number;
  firstEpoch: number | null;
  lastEpoch: number | null;
  meanRewardPerEpochWei: string;
  meanRewardPerEpochXdc: string;
  perDayWei: string;
  perDayXdc: string;
  perDayUsd: string | null;
  perWeekWei: string;
  perWeekXdc: string;
  perWeekUsd: string | null;
  /** 30-day projection. */
  perMonthWei: string;
  perMonthXdc: string;
  perMonthUsd: string | null;
  /** 365-day projection. */
  perYearWei: string;
  perYearXdc: string;
  perYearUsd: string | null;
  /**
   * perYear / stake * 100, two decimals. null when the stake is unknown or
   * zero — the forecast itself never depends on stake.
   */
  annualizedYieldPct: number | null;
}

/** Parse a decimal wei string; null on malformed input (hostile rows). */
function tryWei(value: string | null | undefined): bigint | null {
  if (value == null) return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

/**
 * Forecast future rewards from the trailing mean of the most recent
 * `windowEpochs` ledger rows (any order). Returns null when the window has
 * no parseable rows — a validator with no reward history has no forecast.
 * Projections are linear (mean × epochs per period) and bigint-exact.
 */
export function forecastRewards(
  rows: EpochReward[],
  options: {
    windowEpochs?: number;
    stakeXdc?: number | null;
    priceUsd?: number | null;
  } = {},
): RewardForecast | null {
  const window = Math.max(options.windowEpochs ?? DEFAULT_FORECAST_WINDOW_EPOCHS, 1);
  const priceUsd = options.priceUsd ?? null;
  const stakeXdc = options.stakeXdc ?? null;

  const recent = [...rows].sort((a, b) => b.epoch - a.epoch).slice(0, window);
  const amounts: bigint[] = [];
  let firstEpoch: number | null = null;
  let lastEpoch: number | null = null;
  for (const row of recent) {
    const wei = tryWei(row.rewardWei);
    if (wei == null) continue;
    amounts.push(wei);
    firstEpoch = firstEpoch == null ? row.epoch : Math.min(firstEpoch, row.epoch);
    lastEpoch = lastEpoch == null ? row.epoch : Math.max(lastEpoch, row.epoch);
  }
  if (amounts.length === 0) return null;

  const sum = amounts.reduce((acc, w) => acc + w, 0n);
  const mean = sum / BigInt(amounts.length);
  const day = BigInt(EPOCHS_PER_DAY);

  const perDay = mean * day;
  const perWeek = perDay * 7n;
  const perMonth = perDay * 30n;
  const perYear = perDay * 365n;

  let annualizedYieldPct: number | null = null;
  if (stakeXdc != null && Number.isFinite(stakeXdc) && stakeXdc > 0) {
    const yearlyXdc = Number(perYear) / 1e18;
    if (Number.isFinite(yearlyXdc)) {
      annualizedYieldPct = Math.round((yearlyXdc / stakeXdc) * 10_000) / 100;
    }
  }

  return {
    windowEpochs: amounts.length,
    firstEpoch,
    lastEpoch,
    meanRewardPerEpochWei: mean.toString(),
    meanRewardPerEpochXdc: weiToXdcString(mean.toString()),
    perDayWei: perDay.toString(),
    perDayXdc: weiToXdcString(perDay.toString()),
    perDayUsd: rewardWeiToUsd(perDay.toString(), priceUsd),
    perWeekWei: perWeek.toString(),
    perWeekXdc: weiToXdcString(perWeek.toString()),
    perWeekUsd: rewardWeiToUsd(perWeek.toString(), priceUsd),
    perMonthWei: perMonth.toString(),
    perMonthXdc: weiToXdcString(perMonth.toString()),
    perMonthUsd: rewardWeiToUsd(perMonth.toString(), priceUsd),
    perYearWei: perYear.toString(),
    perYearXdc: weiToXdcString(perYear.toString()),
    perYearUsd: rewardWeiToUsd(perYear.toString(), priceUsd),
    annualizedYieldPct,
  };
}

// ---------------------------------------------------------------------------
// Slashing risk calculator
// ---------------------------------------------------------------------------

export type SlashingRiskLevel = 'low' | 'moderate' | 'high' | 'critical';

export interface SlashingRiskInput {
  /** Live status from the masternode contract; null when chain data is unavailable. */
  status: 'active' | 'standby' | 'penalized' | null;
  /** 'penalized' transitions recorded within the evaluation window. */
  penaltyEvents: number;
  /** Reward shortfalls recorded within the evaluation window. */
  rewardShortfalls: number;
  /** Zero-reward (downtime) epochs within the scored rows. */
  zeroRewardEpochs: number;
  /** Reward efficiency % over the scored rows; null when not computable. */
  efficiencyPct: number | null;
}

export interface SlashingRiskAssessment {
  /** 0-100, higher = riskier. */
  score: number;
  level: SlashingRiskLevel;
  reasons: string[];
  inputs: SlashingRiskInput;
}

export function getSlashingRiskLevel(score: number): SlashingRiskLevel {
  if (score >= 70) return 'critical';
  if (score >= 45) return 'high';
  if (score >= 20) return 'moderate';
  return 'low';
}

/**
 * Slashing risk score (0-100). Being penalized right now dominates (+50);
 * repeated penalty transitions, reward shortfalls and downtime epochs add
 * up, and a poor efficiency floor-raises the score. Every contributor is
 * listed in `reasons` so the alert and the UI can explain the score.
 */
export function computeSlashingRisk(input: SlashingRiskInput): SlashingRiskAssessment {
  let score = 0;
  const reasons: string[] = [];

  if (input.status === 'penalized') {
    score += 50;
    reasons.push('Validator is in the penalized set right now');
  } else if (input.status === 'standby') {
    score += 5;
    reasons.push('Validator is standby, not sealing');
  }

  if (input.penaltyEvents > 0) {
    const contribution = Math.min(input.penaltyEvents * 15, 45);
    score += contribution;
    reasons.push(
      `${input.penaltyEvents} penalty transition${input.penaltyEvents === 1 ? '' : 's'} in the evaluation window`,
    );
  }

  if (input.rewardShortfalls > 0) {
    const contribution = Math.min(input.rewardShortfalls * 5, 25);
    score += contribution;
    reasons.push(
      `${input.rewardShortfalls} reward shortfall${input.rewardShortfalls === 1 ? '' : 's'} in the evaluation window`,
    );
  }

  if (input.zeroRewardEpochs > 0) {
    const contribution = Math.min(input.zeroRewardEpochs * 5, 25);
    score += contribution;
    reasons.push(
      `${input.zeroRewardEpochs} zero-reward (downtime) epoch${input.zeroRewardEpochs === 1 ? '' : 's'} in the evaluation window`,
    );
  }

  if (input.efficiencyPct != null) {
    if (input.efficiencyPct < 50) {
      score += 20;
      reasons.push(`Reward efficiency is critically low (${input.efficiencyPct.toFixed(2)}%)`);
    } else if (input.efficiencyPct < 75) {
      score += 10;
      reasons.push(`Reward efficiency is degraded (${input.efficiencyPct.toFixed(2)}%)`);
    }
  }

  score = Math.min(score, 100);
  return { score, level: getSlashingRiskLevel(score), reasons, inputs: input };
}

// ---------------------------------------------------------------------------
// Stake-efficiency score
// ---------------------------------------------------------------------------

export interface StakeEfficiencyScore {
  /**
   * 0-100 composite: 70% realized-vs-theoretical efficiency, 30%
   * annualized yield vs the target APY. When only one component is known
   * the weights renormalize; null when neither is known.
   */
  score: number | null;
  efficiencyPct: number | null;
  annualizedYieldPct: number | null;
  targetApyPct: number;
}

export function computeStakeEfficiency(
  input: {
    efficiencyPct: number | null;
    annualizedYieldPct: number | null;
    targetApyPct?: number;
  },
): StakeEfficiencyScore {
  const targetApyPct =
    input.targetApyPct != null && Number.isFinite(input.targetApyPct) && input.targetApyPct > 0
      ? input.targetApyPct
      : DEFAULT_TARGET_APY_PCT;

  const efficiencyComponent =
    input.efficiencyPct != null ? Math.min(Math.max(input.efficiencyPct, 0), 100) : null;
  const yieldComponent =
    input.annualizedYieldPct != null
      ? Math.min(Math.max(input.annualizedYieldPct / targetApyPct, 0), 1) * 100
      : null;

  let score: number | null = null;
  if (efficiencyComponent != null && yieldComponent != null) {
    score = Math.round((efficiencyComponent * 0.7 + yieldComponent * 0.3) * 100) / 100;
  } else if (efficiencyComponent != null) {
    score = Math.round(efficiencyComponent * 100) / 100;
  } else if (yieldComponent != null) {
    score = Math.round(yieldComponent * 100) / 100;
  }

  return {
    score,
    efficiencyPct: input.efficiencyPct,
    annualizedYieldPct: input.annualizedYieldPct,
    targetApyPct,
  };
}

// ---------------------------------------------------------------------------
// Missed-block cost estimator
// ---------------------------------------------------------------------------

export interface MissedBlockCostEstimate {
  /** Total reward left on the table (missed signatures + downtime). */
  totalCostWei: string;
  totalCostXdc: string;
  totalCostUsd: string | null;
  downtimeEpochs: number;
  missedSignatureEpochs: number;
  /** Average cost of one fully missed epoch (downtime / penalized). */
  costPerDowntimeEpochWei: string | null;
  costPerDowntimeEpochXdc: string | null;
  costPerDowntimeEpochUsd: string | null;
  /** Average cost of one partial epoch (missed signatures). */
  costPerMissedSignatureEpochWei: string | null;
  costPerMissedSignatureEpochXdc: string | null;
  costPerMissedSignatureEpochUsd: string | null;
}

/**
 * What missed blocks actually cost, from the ledger's loss attribution
 * (Issue #738): totals plus a per-event average for each cause, so an
 * operator can price "one more night offline" or "one more partial epoch".
 */
export function estimateMissedBlockCost(
  rows: EpochReward[],
  priceUsd: number | null = null,
): MissedBlockCostEstimate {
  const eff = computeRewardEfficiency(rows);
  const downtime = BigInt(eff.loss.downtimeWei);
  const missed = BigInt(eff.loss.missedSignaturesWei);

  const perDowntime = eff.loss.downtimeEpochs > 0 ? downtime / BigInt(eff.loss.downtimeEpochs) : null;
  const perMissed =
    eff.loss.missedSignatureEpochs > 0 ? missed / BigInt(eff.loss.missedSignatureEpochs) : null;

  return {
    totalCostWei: eff.loss.totalWei,
    totalCostXdc: eff.loss.totalXdc,
    totalCostUsd: rewardWeiToUsd(eff.loss.totalWei, priceUsd),
    downtimeEpochs: eff.loss.downtimeEpochs,
    missedSignatureEpochs: eff.loss.missedSignatureEpochs,
    costPerDowntimeEpochWei: perDowntime?.toString() ?? null,
    costPerDowntimeEpochXdc: perDowntime != null ? weiToXdcString(perDowntime.toString()) : null,
    costPerDowntimeEpochUsd:
      perDowntime != null ? rewardWeiToUsd(perDowntime.toString(), priceUsd) : null,
    costPerMissedSignatureEpochWei: perMissed?.toString() ?? null,
    costPerMissedSignatureEpochXdc:
      perMissed != null ? weiToXdcString(perMissed.toString()) : null,
    costPerMissedSignatureEpochUsd:
      perMissed != null ? rewardWeiToUsd(perMissed.toString(), priceUsd) : null,
  };
}

// ---------------------------------------------------------------------------
// Combined economic health report
// ---------------------------------------------------------------------------

export type EconomicHealthGrade = 'A' | 'B' | 'C' | 'D' | 'F';

export interface EconomicHealthReport {
  /** 0-100 composite of stake efficiency and (100 - slashing risk). */
  healthScore: number | null;
  grade: EconomicHealthGrade | null;
  forecast: RewardForecast | null;
  slashingRisk: SlashingRiskAssessment;
  stakeEfficiency: StakeEfficiencyScore;
  missedBlockCost: MissedBlockCostEstimate;
}

export function getEconomicHealthGrade(score: number): EconomicHealthGrade {
  if (score >= 90) return 'A';
  if (score >= 75) return 'B';
  if (score >= 60) return 'C';
  if (score >= 40) return 'D';
  return 'F';
}

/**
 * Combine the four signals into one report. `rows` are the ledger rows for
 * the evaluation range (any order); penalty / shortfall counts cover the
 * same window and are supplied by the caller (chain + DB lookups live in
 * the API route — this module stays pure).
 */
export function buildEconomicHealthReport(input: {
  rows: EpochReward[];
  status: SlashingRiskInput['status'];
  stakeXdc?: number | null;
  penaltyEvents?: number;
  rewardShortfalls?: number;
  priceUsd?: number | null;
  forecastWindowEpochs?: number;
  targetApyPct?: number;
}): EconomicHealthReport {
  const priceUsd = input.priceUsd ?? null;

  const efficiency = computeRewardEfficiency(input.rows);
  const forecast = forecastRewards(input.rows, {
    windowEpochs: input.forecastWindowEpochs,
    stakeXdc: input.stakeXdc,
    priceUsd,
  });

  const slashingRisk = computeSlashingRisk({
    status: input.status,
    penaltyEvents: input.penaltyEvents ?? 0,
    rewardShortfalls: input.rewardShortfalls ?? 0,
    zeroRewardEpochs: efficiency.loss.downtimeEpochs,
    efficiencyPct: efficiency.efficiencyPct,
  });

  const stakeEfficiency = computeStakeEfficiency({
    efficiencyPct: efficiency.efficiencyPct,
    annualizedYieldPct: forecast?.annualizedYieldPct ?? null,
    targetApyPct: input.targetApyPct,
  });

  const missedBlockCost = estimateMissedBlockCost(input.rows, priceUsd);

  let healthScore: number | null = null;
  const safety = 100 - slashingRisk.score;
  if (stakeEfficiency.score != null) {
    healthScore = Math.round((stakeEfficiency.score * 0.5 + safety * 0.5) * 100) / 100;
  } else if (input.rows.length > 0) {
    // No efficiency baseline — report safety only.
    healthScore = safety;
  }

  return {
    healthScore,
    grade: healthScore != null ? getEconomicHealthGrade(healthScore) : null,
    forecast,
    slashingRisk,
    stakeEfficiency,
    missedBlockCost,
  };
}
