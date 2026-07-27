/**
 * Reward Payout Reconciliation + Voter Reward Distribution Audit (Issue #741)
 *
 * Two layers of accounting on top of the operator reward ledger (Epic #477):
 *
 *  1. Payout reconciliation — per epoch, the ledger's actual reward
 *     (reward_wei, observed via XDPoS_getRewardByHash) is reconciled against
 *     the uniform-share expectation (expected_wei, migration 151). Epochs
 *     classify as matched (within tolerance), shortfall, surplus, or
 *     unreconciled (no expectation persisted). This is the "did the chain pay
 *     what the distribution rules say it should" check.
 *
 *  2. Voter reward distribution audit — XDPoS splits each masternode's epoch
 *     reward between the node owner and its voters: a configurable share
 *     (REWARD_VOTER_SHARE_PCT, default 90%) is distributed to voters
 *     proportionally to their stake. Given the voter stakes and the payouts
 *     that were actually delivered, this module computes the exact expected
 *     per-voter distribution (bigint, floor + deterministic remainder to the
 *     largest stakeholder so shares sum exactly to the pool) and audits each
 *     actual payout against it: matched / underpaid / overpaid / missing /
 *     unexpected.
 *
 * Audit runs are persisted to skynet.reward_payout_audits (migration 175) —
 * one row per (masternode, epoch) with the per-voter findings as JSONB — so
 * the distribution audit survives restarts and can be listed later.
 *
 * All wei math is bigint-exact. The computation functions are pure (no I/O);
 * only the persistence helpers touch the DB and they degrade to null (like
 * the reward ledger) when migration 175 has not been applied yet.
 */

import { queryAll } from './db';
import { logger } from './logger';
import {
  normalizeAddress,
  weiToXdcString,
  type EpochReward,
} from './reward-ledger';

// ---------------------------------------------------------------------------
// Voter share configuration
// ---------------------------------------------------------------------------

/**
 * Percentage of a masternode's epoch reward that belongs to its voters
 * (the rest is the owner share). Env override REWARD_VOTER_SHARE_PCT;
 * default 90 (XDPoS voter share). Must be in (0, 100].
 */
export function getVoterSharePct(): number {
  const raw = process.env.REWARD_VOTER_SHARE_PCT;
  if (raw != null && raw !== '') {
    const parsed = parseFloat(raw);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 100) return parsed;
  }
  return 90;
}

// ---------------------------------------------------------------------------
// Voter distribution (pure)
// ---------------------------------------------------------------------------

export interface VoterStake {
  /** 0x/xdc voter address (normalized on use). */
  address: string;
  stakeWei: string;
}

export interface VoterExpectedPayout {
  address: string; // 0x-prefixed lowercase
  stakeWei: string;
  expectedWei: string;
  expectedXdc: string;
  /** Share of the total stake, in percent (2 decimals). */
  stakePct: number;
}

export interface VoterDistribution {
  /** Total epoch reward the split is derived from (wei). */
  epochRewardWei: string;
  voterSharePct: number;
  /** Pool distributed to voters: floor(epochReward * sharePct / 100). */
  voterPoolWei: string;
  voterPoolXdc: string;
  /** Remainder kept by the masternode owner. */
  ownerShareWei: string;
  ownerShareXdc: string;
  totalStakeWei: string;
  payouts: VoterExpectedPayout[];
}

/** Parse a decimal wei string; null on malformed input (hostile rows). */
function tryWei(value: string | null | undefined): bigint | null {
  if (value == null) return null;
  try {
    const parsed = BigInt(value);
    return parsed >= 0n ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Compute the exact expected voter distribution for one epoch.
 *
 * The voter pool is floor(epochReward * sharePct / 100) in basis-point-safe
 * bigint math. Each voter's share is floor(pool * stake / totalStake); the
 * truncation remainder is assigned to the largest stakeholder (ties broken
 * by address) so the per-voter shares always sum exactly to the pool —
 * a reconciler's first invariant.
 *
 * Voters with zero/invalid stakes are ignored. Returns null when there is
 * no stake to distribute against (nothing meaningful to audit).
 */
export function computeVoterDistribution(
  epochRewardWei: string,
  stakes: VoterStake[],
  voterSharePct: number = getVoterSharePct(),
): VoterDistribution | null {
  const reward = tryWei(epochRewardWei);
  if (reward == null || !Number.isFinite(voterSharePct) || voterSharePct <= 0 || voterSharePct > 100) {
    return null;
  }

  // Aggregate duplicate voter entries and drop invalid/zero stakes.
  const stakeByVoter = new Map<string, bigint>();
  for (const stake of stakes) {
    const wei = tryWei(stake.stakeWei);
    if (wei == null || wei <= 0n) continue;
    const address = normalizeAddress(stake.address);
    stakeByVoter.set(address, (stakeByVoter.get(address) ?? 0n) + wei);
  }
  if (stakeByVoter.size === 0) return null;

  const totalStake = [...stakeByVoter.values()].reduce((acc, s) => acc + s, 0n);
  const shareBp = BigInt(Math.round(voterSharePct * 100));
  const pool = (reward * shareBp) / 10_000n;

  // floor shares + deterministic remainder to the largest stakeholder.
  let distributed = 0n;
  let largest: { address: string; stake: bigint } | null = null;
  const payouts: VoterExpectedPayout[] = [];
  for (const [address, stake] of [...stakeByVoter.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    const share = (pool * stake) / totalStake;
    distributed += share;
    if (largest == null || stake > largest.stake) largest = { address, stake };
    payouts.push({
      address,
      stakeWei: stake.toString(),
      expectedWei: share.toString(),
      expectedXdc: '', // filled after remainder assignment
      stakePct: Number((stake * 10_000n) / totalStake) / 100,
    });
  }

  const remainder = pool - distributed;
  if (remainder > 0n && largest != null) {
    const top = payouts.find((p) => p.address === largest!.address);
    if (top) top.expectedWei = (BigInt(top.expectedWei) + remainder).toString();
  }
  for (const payout of payouts) payout.expectedXdc = weiToXdcString(payout.expectedWei);

  return {
    epochRewardWei: reward.toString(),
    voterSharePct,
    voterPoolWei: pool.toString(),
    voterPoolXdc: weiToXdcString(pool.toString()),
    ownerShareWei: (reward - pool).toString(),
    ownerShareXdc: weiToXdcString((reward - pool).toString()),
    totalStakeWei: totalStake.toString(),
    payouts,
  };
}

// ---------------------------------------------------------------------------
// Voter distribution audit (pure)
// ---------------------------------------------------------------------------

export type VoterPayoutStatus = 'matched' | 'underpaid' | 'overpaid' | 'missing' | 'unexpected';

export interface VoterAuditFinding {
  address: string;
  status: VoterPayoutStatus;
  expectedWei: string | null;
  actualWei: string | null;
  /** actual - expected (negative when underpaid); null when either side is absent. */
  deltaWei: string | null;
}

export interface VoterDistributionAudit {
  ok: boolean;
  voterSharePct: number;
  voterPoolWei: string;
  ownerShareWei: string;
  totalExpectedWei: string;
  totalActualWei: string;
  /** Sum of |delta| over mismatched voters (0 when fully matched). */
  discrepancyWei: string;
  toleranceWei: string;
  voterCount: number;
  matchedCount: number;
  underpaidCount: number;
  overpaidCount: number;
  missingCount: number;
  unexpectedCount: number;
  findings: VoterAuditFinding[];
}

/**
 * Audit actual voter payouts against the expected distribution. `actuals`
 * maps voter address → paid amount (wei); voters absent from the map (or
 * paid less/more than expected beyond toleranceWei) are flagged, as are
 * payouts to addresses with no stake record ('unexpected').
 *
 * ok is true only when every expected payout matched within tolerance and
 * there are no unexpected payouts. totalExpectedWei always equals
 * voterPoolWei — the sum-of-shares invariant.
 */
export function auditVoterDistribution(
  distribution: VoterDistribution,
  actuals: Map<string, string>,
  toleranceWei = '0',
): VoterDistributionAudit {
  const tolerance = tryWei(toleranceWei) ?? 0n;
  const normalizedActuals = new Map<string, bigint>();
  for (const [address, amountWei] of actuals) {
    const wei = tryWei(amountWei);
    if (wei == null) continue;
    normalizedActuals.set(normalizeAddress(address), wei);
  }

  const findings: VoterAuditFinding[] = [];
  let matched = 0;
  let underpaid = 0;
  let overpaid = 0;
  let missing = 0;
  let unexpected = 0;
  let totalActual = 0n;
  let discrepancy = 0n;

  for (const payout of distribution.payouts) {
    const expected = BigInt(payout.expectedWei);
    const actual = normalizedActuals.get(payout.address);
    if (actual == null) {
      missing++;
      discrepancy += expected;
      findings.push({
        address: payout.address,
        status: 'missing',
        expectedWei: payout.expectedWei,
        actualWei: null,
        deltaWei: null,
      });
      continue;
    }
    normalizedActuals.delete(payout.address);
    totalActual += actual;
    const delta = actual - expected;
    const absDelta = delta < 0n ? -delta : delta;
    if (absDelta <= tolerance) {
      matched++;
      findings.push({
        address: payout.address,
        status: 'matched',
        expectedWei: payout.expectedWei,
        actualWei: actual.toString(),
        deltaWei: delta.toString(),
      });
    } else if (delta < 0n) {
      underpaid++;
      discrepancy += absDelta;
      findings.push({
        address: payout.address,
        status: 'underpaid',
        expectedWei: payout.expectedWei,
        actualWei: actual.toString(),
        deltaWei: delta.toString(),
      });
    } else {
      overpaid++;
      discrepancy += absDelta;
      findings.push({
        address: payout.address,
        status: 'overpaid',
        expectedWei: payout.expectedWei,
        actualWei: actual.toString(),
        deltaWei: delta.toString(),
      });
    }
  }

  for (const [address, actual] of [...normalizedActuals.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    unexpected++;
    totalActual += actual;
    discrepancy += actual;
    findings.push({
      address,
      status: 'unexpected',
      expectedWei: null,
      actualWei: actual.toString(),
      deltaWei: null,
    });
  }

  return {
    ok: underpaid === 0 && overpaid === 0 && missing === 0 && unexpected === 0,
    voterSharePct: distribution.voterSharePct,
    voterPoolWei: distribution.voterPoolWei,
    ownerShareWei: distribution.ownerShareWei,
    totalExpectedWei: distribution.voterPoolWei,
    totalActualWei: totalActual.toString(),
    discrepancyWei: discrepancy.toString(),
    toleranceWei: tolerance.toString(),
    voterCount: distribution.payouts.length,
    matchedCount: matched,
    underpaidCount: underpaid,
    overpaidCount: overpaid,
    missingCount: missing,
    unexpectedCount: unexpected,
    findings,
  };
}

// ---------------------------------------------------------------------------
// Masternode-level payout reconciliation (pure)
// ---------------------------------------------------------------------------

export type PayoutReconciliationStatus = 'matched' | 'shortfall' | 'surplus' | 'unreconciled';

export interface EpochPayoutReconciliation {
  epoch: number;
  checkpointBlock: number;
  status: PayoutReconciliationStatus;
  actualWei: string;
  /** null when actualWei is malformed (hostile ledger rows). */
  actualXdc: string | null;
  expectedWei: string | null;
  expectedXdc: string | null;
  /** actual - expected; null when unreconciled. */
  deltaWei: string | null;
  /** Percent below/above expectation (2 decimals, signed); null when unreconciled or zero expectation. */
  deltaPct: number | null;
  source: EpochReward['source'];
}

export interface PayoutReconciliationReport {
  evaluatedEpochs: number;
  unreconciledEpochs: number;
  matchedCount: number;
  shortfallCount: number;
  surplusCount: number;
  firstEpoch: number | null;
  lastEpoch: number | null;
  totalActualWei: string;
  totalActualXdc: string;
  totalExpectedWei: string;
  totalExpectedXdc: string;
  /** totalExpected - totalActual over evaluated epochs (positive = underpaid overall). */
  netDeltaWei: string;
  netDeltaXdc: string;
  /** Sum of |delta| over mismatched epochs. */
  discrepancyWei: string;
  toleranceWei: string;
  epochs: EpochPayoutReconciliation[];
}

/**
 * Reconcile per-epoch actual payouts against the persisted expectations
 * over a set of ledger rows. An epoch is 'matched' when |actual - expected|
 * is within toleranceWei, 'shortfall'/'surplus' when it deviates beyond it,
 * and 'unreconciled' when the epoch has no persisted expectation (pre-151
 * or estimated rows) — unreconciled epochs are reported but excluded from
 * the totals so the numbers stay apples-to-apples.
 */
export function reconcilePayouts(
  rows: EpochReward[],
  toleranceWei = '0',
): PayoutReconciliationReport {
  const tolerance = tryWei(toleranceWei) ?? 0n;
  const epochs: EpochPayoutReconciliation[] = [];
  let evaluated = 0;
  let unreconciled = 0;
  let matched = 0;
  let shortfall = 0;
  let surplus = 0;
  let totalActual = 0n;
  let totalExpected = 0n;
  let discrepancy = 0n;
  let firstEpoch: number | null = null;
  let lastEpoch: number | null = null;

  for (const row of [...rows].sort((a, b) => a.epoch - b.epoch)) {
    firstEpoch = firstEpoch == null ? row.epoch : Math.min(firstEpoch, row.epoch);
    lastEpoch = lastEpoch == null ? row.epoch : Math.max(lastEpoch, row.epoch);

    const actual = tryWei(row.rewardWei);
    const expected = tryWei(row.expectedRewardWei);
    if (actual == null || expected == null) {
      unreconciled++;
      epochs.push({
        epoch: row.epoch,
        checkpointBlock: row.checkpointBlock,
        status: 'unreconciled',
        actualWei: row.rewardWei,
        actualXdc: actual != null ? weiToXdcString(actual.toString()) : null,
        expectedWei: row.expectedRewardWei ?? null,
        expectedXdc: expected != null ? weiToXdcString(expected.toString()) : null,
        deltaWei: null,
        deltaPct: null,
        source: row.source,
      });
      continue;
    }

    evaluated++;
    totalActual += actual;
    totalExpected += expected;
    const delta = actual - expected;
    const absDelta = delta < 0n ? -delta : delta;
    const deltaPct =
      expected > 0n ? (Number((delta * 10_000n) / expected) / 100) : null;

    let status: PayoutReconciliationStatus;
    if (absDelta <= tolerance) {
      status = 'matched';
      matched++;
    } else if (delta < 0n) {
      status = 'shortfall';
      shortfall++;
      discrepancy += absDelta;
    } else {
      status = 'surplus';
      surplus++;
      discrepancy += absDelta;
    }

    epochs.push({
      epoch: row.epoch,
      checkpointBlock: row.checkpointBlock,
      status,
      actualWei: actual.toString(),
      actualXdc: weiToXdcString(actual.toString()),
      expectedWei: expected.toString(),
      expectedXdc: weiToXdcString(expected.toString()),
      deltaWei: delta.toString(),
      deltaPct,
      source: row.source,
    });
  }

  const netDelta = totalExpected - totalActual;
  return {
    evaluatedEpochs: evaluated,
    unreconciledEpochs: unreconciled,
    matchedCount: matched,
    shortfallCount: shortfall,
    surplusCount: surplus,
    firstEpoch,
    lastEpoch,
    totalActualWei: totalActual.toString(),
    totalActualXdc: weiToXdcString(totalActual.toString()),
    totalExpectedWei: totalExpected.toString(),
    totalExpectedXdc: weiToXdcString(totalExpected.toString()),
    netDeltaWei: netDelta.toString(),
    netDeltaXdc: weiToXdcString((netDelta < 0n ? -netDelta : netDelta).toString()),
    discrepancyWei: discrepancy.toString(),
    toleranceWei: tolerance.toString(),
    epochs,
  };
}

// ---------------------------------------------------------------------------
// Audit persistence (migration 175)
// ---------------------------------------------------------------------------

export interface PayoutAuditRecord {
  address: string; // masternode, 0x-prefixed lowercase
  epoch: number;
  checkpointBlock: number;
  epochRewardWei: string;
  audit: VoterDistributionAudit;
}

function isUndefinedTableError(error: unknown): boolean {
  return (error as { code?: string })?.code === '42P01';
}

function auditStatus(audit: VoterDistributionAudit): 'matched' | 'mismatch' | 'incomplete' {
  if (audit.ok) return 'matched';
  if (audit.missingCount > 0 || audit.unexpectedCount > 0) return 'incomplete';
  return 'mismatch';
}

/**
 * Persist one voter-distribution audit run; idempotent per (address, epoch) —
 * re-auditing an epoch overwrites the previous findings so the table always
 * reflects the latest audit. Returns false when persistence is unavailable
 * (migration 175 not applied); throws on unexpected DB errors.
 */
export async function recordPayoutAudit(record: PayoutAuditRecord): Promise<boolean> {
  const { audit } = record;
  try {
    await queryAll<{ id: string }>(
      `INSERT INTO skynet.reward_payout_audits
         (address, epoch, checkpoint_block, epoch_reward_wei, voter_pool_wei, owner_share_wei,
          voters_audited, matched_count, underpaid_count, overpaid_count, missing_count,
          unexpected_count, total_expected_wei, total_actual_wei, discrepancy_wei, status, findings)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
       ON CONFLICT ON CONSTRAINT reward_payout_audits_unique DO UPDATE SET
         checkpoint_block = EXCLUDED.checkpoint_block,
         epoch_reward_wei = EXCLUDED.epoch_reward_wei,
         voter_pool_wei = EXCLUDED.voter_pool_wei,
         owner_share_wei = EXCLUDED.owner_share_wei,
         voters_audited = EXCLUDED.voters_audited,
         matched_count = EXCLUDED.matched_count,
         underpaid_count = EXCLUDED.underpaid_count,
         overpaid_count = EXCLUDED.overpaid_count,
         missing_count = EXCLUDED.missing_count,
         unexpected_count = EXCLUDED.unexpected_count,
         total_expected_wei = EXCLUDED.total_expected_wei,
         total_actual_wei = EXCLUDED.total_actual_wei,
         discrepancy_wei = EXCLUDED.discrepancy_wei,
         status = EXCLUDED.status,
         findings = EXCLUDED.findings,
         audited_at = NOW()
       RETURNING id`,
      [
        normalizeAddress(record.address),
        record.epoch,
        record.checkpointBlock,
        record.epochRewardWei,
        audit.voterPoolWei,
        audit.ownerShareWei,
        audit.voterCount,
        audit.matchedCount,
        audit.underpaidCount,
        audit.overpaidCount,
        audit.missingCount,
        audit.unexpectedCount,
        audit.totalExpectedWei,
        audit.totalActualWei,
        audit.discrepancyWei,
        auditStatus(audit),
        JSON.stringify(audit.findings),
      ],
    );
    return true;
  } catch (error) {
    if (isUndefinedTableError(error)) return false;
    throw error;
  }
}

export interface PayoutAuditHistoryEntry {
  address: string;
  epoch: number;
  checkpointBlock: number;
  epochRewardWei: string;
  status: 'matched' | 'mismatch' | 'incomplete';
  votersAudited: number;
  matchedCount: number;
  underpaidCount: number;
  overpaidCount: number;
  missingCount: number;
  unexpectedCount: number;
  totalExpectedWei: string;
  totalActualWei: string;
  discrepancyWei: string;
  findings: VoterAuditFinding[];
  auditedAt: string;
}

interface PayoutAuditRow {
  id: string;
  address: string;
  epoch: number;
  checkpoint_block: string;
  epoch_reward_wei: string;
  voters_audited: number;
  matched_count: number;
  underpaid_count: number;
  overpaid_count: number;
  missing_count: number;
  unexpected_count: number;
  total_expected_wei: string;
  total_actual_wei: string;
  discrepancy_wei: string;
  status: 'matched' | 'mismatch' | 'incomplete';
  findings: VoterAuditFinding[] | string;
  audited_at: string;
}

/**
 * Recorded voter-distribution audits for a masternode, newest epoch first.
 * Returns null when migration 175 has not been applied yet.
 */
export async function listPayoutAudits(
  address: string,
  limit = 50,
): Promise<PayoutAuditHistoryEntry[] | null> {
  const capped = Math.min(Math.max(limit, 1), 500);
  try {
    const rows = await queryAll<PayoutAuditRow>(
      `SELECT id, address, epoch, checkpoint_block, epoch_reward_wei::text,
              voters_audited, matched_count, underpaid_count, overpaid_count,
              missing_count, unexpected_count,
              total_expected_wei::text, total_actual_wei::text, discrepancy_wei::text,
              status, findings, audited_at
       FROM skynet.reward_payout_audits
       WHERE address = $1
       ORDER BY epoch DESC
       LIMIT $2`,
      [normalizeAddress(address), capped],
    );
    return rows.map((r) => ({
      address: r.address,
      epoch: r.epoch,
      checkpointBlock: Number(r.checkpoint_block),
      epochRewardWei: r.epoch_reward_wei,
      status: r.status,
      votersAudited: r.voters_audited,
      matchedCount: r.matched_count,
      underpaidCount: r.underpaid_count,
      overpaidCount: r.overpaid_count,
      missingCount: r.missing_count,
      unexpectedCount: r.unexpected_count,
      totalExpectedWei: r.total_expected_wei,
      totalActualWei: r.total_actual_wei,
      discrepancyWei: r.discrepancy_wei,
      findings: typeof r.findings === 'string' ? JSON.parse(r.findings) : r.findings,
      auditedAt: r.audited_at,
    }));
  } catch (error) {
    if (isUndefinedTableError(error)) return null;
    logger.warn('[RewardReconciliation] audit history unavailable', {
      error: (error as Error).message,
    });
    throw error;
  }
}
