/**
 * Masternode rewards / APY calculator (#1147). Pure — no I/O.
 *
 * Model (an ESTIMATE, not a guarantee): the epoch reward pool is split evenly
 * across active masternodes; a position earns its pro-rata share of one
 * masternode's cut (stake / 10M required stake), scaled by the signing rate,
 * minus the operator commission.
 */

/** Minimum XDC stake for one masternode (issue #106). */
export const REQUIRED_STAKE_XDC = 10_000_000;

export interface RewardsEstimateInput {
  /** XDC staked. */
  stake: number;
  /** 0..1 fraction of assigned signing duties performed. */
  signingRate: number;
  /** 0..100 percent of gross reward kept by the operator. */
  commissionPct: number;
  /** Total XDC distributed across all masternodes in one epoch. */
  epochReward: number;
  activeMasternodes: number;
  epochsPerYear: number;
  /** null when no price is available. */
  xdcUsd: number | null;
}

export interface RewardsEstimate {
  perEpochXdc: number;
  monthlyXdc: number;
  yearlyXdc: number;
  perEpochUsd: number | null;
  monthlyUsd: number | null;
  yearlyUsd: number | null;
  /** yearly / stake * 100; null when stake is 0. */
  apyPct: number | null;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export function estimateRewards(input: RewardsEstimateInput): RewardsEstimate {
  const { stake, signingRate, commissionPct, epochReward, activeMasternodes, epochsPerYear, xdcUsd } = input;
  for (const [k, v] of Object.entries({ stake, signingRate, commissionPct, epochReward, activeMasternodes, epochsPerYear })) {
    if (typeof v !== 'number' || Number.isNaN(v)) throw new Error(`${k} must be a number`);
  }
  const s = clamp(stake, 0, Number.MAX_SAFE_INTEGER);
  const rate = clamp(signingRate, 0, 1);
  const keep = 1 - clamp(commissionPct, 0, 100) / 100;
  const perNode = activeMasternodes > 0 && epochReward > 0 ? epochReward / activeMasternodes : 0;

  const perEpochXdc = perNode * (s / REQUIRED_STAKE_XDC) * rate * keep;
  const yearlyXdc = perEpochXdc * epochsPerYear;
  const monthlyXdc = yearlyXdc / 12;
  const usd = (x: number) => (xdcUsd != null && Number.isFinite(xdcUsd) && xdcUsd > 0 ? x * xdcUsd : null);

  return {
    perEpochXdc,
    monthlyXdc,
    yearlyXdc,
    perEpochUsd: usd(perEpochXdc),
    monthlyUsd: usd(monthlyXdc),
    yearlyUsd: usd(yearlyXdc),
    apyPct: s > 0 ? (yearlyXdc / s) * 100 : null,
  };
}
