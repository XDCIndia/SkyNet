/**
 * Reward Efficiency Score (Issue #738)
 *
 * An honest "how efficient is my masternode" number built on the reward
 * ledger (Epic #477): realized rewards vs the theoretical maximum for the
 * same epochs, with the gap attributed to its two causes:
 *
 *  - Missed signatures: the node sealed the epoch but signed fewer blocks
 *    than its peers, so it received a partial reward (0 < actual < expected).
 *  - Downtime: the node was absent or penalized for the whole epoch and
 *    received nothing (actual = 0 while the epoch had an expectation).
 *
 * The theoretical maximum is the same uniform-share expectation the ledger
 * already persists (expected_wei, migration 151): the truncated mean of all
 * masternode rewards in the epoch. Epochs without a known expectation
 * (pre-151 rows, estimated rows) are excluded from the score and reported
 * as unevaluatedEpochs so the ratio stays apples-to-apples.
 *
 * All wei math is bigint-exact; the score is computed in basis points and
 * returned with 2 decimals. Pure module — no I/O, fully unit-testable.
 */

import { weiToXdcString, type EpochReward } from './reward-ledger';

export interface RewardLossAttribution {
  /** Total reward left on the table: theoretical - realized (wei). */
  totalWei: string;
  totalXdc: string;
  /** Loss from partial epochs (missed signatures). */
  missedSignaturesWei: string;
  missedSignaturesXdc: string;
  /** Loss from zero-reward epochs (downtime / penalized). */
  downtimeWei: string;
  downtimeXdc: string;
  missedSignatureEpochs: number;
  downtimeEpochs: number;
}

export interface RewardEfficiency {
  /** Epochs with a known expectation — the ones the score covers. */
  evaluatedEpochs: number;
  /** Ledger rows without an expectation (excluded from the score). */
  unevaluatedEpochs: number;
  firstEpoch: number | null;
  lastEpoch: number | null;
  /** Actual rewards over the evaluated epochs. */
  realizedWei: string;
  realizedXdc: string;
  /** Theoretical maximum over the same epochs. */
  theoreticalWei: string;
  theoreticalXdc: string;
  /**
   * realized / theoretical * 100, two decimals. Can exceed 100 when the
   * node out-earns the uniform-share expectation. null when there is no
   * theoretical baseline (no evaluated epochs, or zero expectation).
   */
  efficiencyPct: number | null;
  loss: RewardLossAttribution;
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
 * Compute the reward efficiency score over a set of ledger rows (any epoch
 * range, ascending or not). loss.totalWei always equals
 * loss.missedSignaturesWei + loss.downtimeWei, and equals
 * theoreticalWei - realizedWei whenever realized <= theoretical.
 */
export function computeRewardEfficiency(rows: EpochReward[]): RewardEfficiency {
  let realized = 0n;
  let theoretical = 0n;
  let missedSignatures = 0n;
  let downtime = 0n;
  let missedSignatureEpochs = 0;
  let downtimeEpochs = 0;
  let evaluatedEpochs = 0;
  let unevaluatedEpochs = 0;
  let firstEpoch: number | null = null;
  let lastEpoch: number | null = null;

  for (const row of rows) {
    firstEpoch = firstEpoch == null ? row.epoch : Math.min(firstEpoch, row.epoch);
    lastEpoch = lastEpoch == null ? row.epoch : Math.max(lastEpoch, row.epoch);

    const expected = tryWei(row.expectedRewardWei);
    const actual = tryWei(row.rewardWei);
    if (expected == null || actual == null) {
      unevaluatedEpochs++;
      continue;
    }

    evaluatedEpochs++;
    realized += actual;
    theoretical += expected;

    const gap = expected - actual;
    if (gap <= 0n) continue;
    if (actual === 0n) {
      downtime += gap;
      downtimeEpochs++;
    } else {
      missedSignatures += gap;
      missedSignatureEpochs++;
    }
  }

  const lossTotal = missedSignatures + downtime;
  return {
    evaluatedEpochs,
    unevaluatedEpochs,
    firstEpoch,
    lastEpoch,
    realizedWei: realized.toString(),
    realizedXdc: weiToXdcString(realized.toString()),
    theoreticalWei: theoretical.toString(),
    theoreticalXdc: weiToXdcString(theoretical.toString()),
    efficiencyPct:
      theoretical > 0n ? Number((realized * 10_000n) / theoretical) / 100 : null,
    loss: {
      totalWei: lossTotal.toString(),
      totalXdc: weiToXdcString(lossTotal.toString()),
      missedSignaturesWei: missedSignatures.toString(),
      missedSignaturesXdc: weiToXdcString(missedSignatures.toString()),
      downtimeWei: downtime.toString(),
      downtimeXdc: weiToXdcString(downtime.toString()),
      missedSignatureEpochs,
      downtimeEpochs,
    },
  };
}
