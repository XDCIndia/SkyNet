import { describe, it, expect } from 'vitest';
import {
  auditVoterDistribution,
  computeVoterDistribution,
  getVoterSharePct,
  reconcilePayouts,
} from '@/lib/reward-reconciliation';
import { EPOCH_LENGTH, EpochReward } from '@/lib/reward-ledger';

const XDC = 10n ** 18n;
const VOTER_A = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const VOTER_B = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const VOTER_C = '0xcccccccccccccccccccccccccccccccccccccccc';
const MN_A = '0x1111111111111111111111111111111111111111';

function xdc(n: number): string {
  return (BigInt(n) * XDC).toString();
}

function makeRow(overrides: Partial<EpochReward> = {}): EpochReward {
  return {
    address: MN_A,
    epoch: 12000,
    checkpointBlock: 12000 * EPOCH_LENGTH,
    rewardWei: xdc(100),
    expectedRewardWei: xdc(100),
    source: 'chain',
    ...overrides,
  };
}

describe('reward-reconciliation: getVoterSharePct', () => {
  it('defaults to 90 when the env var is absent', () => {
    delete process.env.REWARD_VOTER_SHARE_PCT;
    expect(getVoterSharePct()).toBe(90);
  });

  it('honors a valid env override and rejects garbage', () => {
    process.env.REWARD_VOTER_SHARE_PCT = '75';
    expect(getVoterSharePct()).toBe(75);
    process.env.REWARD_VOTER_SHARE_PCT = 'not-a-number';
    expect(getVoterSharePct()).toBe(90);
    process.env.REWARD_VOTER_SHARE_PCT = '150';
    expect(getVoterSharePct()).toBe(90);
    delete process.env.REWARD_VOTER_SHARE_PCT;
  });
});

describe('reward-reconciliation: computeVoterDistribution', () => {
  it('splits the epoch reward 90/10 between voters and owner by default', () => {
    const dist = computeVoterDistribution(xdc(100), [
      { address: VOTER_A, stakeWei: xdc(600) },
      { address: VOTER_B, stakeWei: xdc(400) },
    ]);

    expect(dist).not.toBeNull();
    expect(dist!.voterSharePct).toBe(90);
    expect(dist!.voterPoolWei).toBe(xdc(90));
    expect(dist!.ownerShareWei).toBe(xdc(10));
    expect(dist!.totalStakeWei).toBe(xdc(1000));
    const a = dist!.payouts.find((p) => p.address === VOTER_A)!;
    const b = dist!.payouts.find((p) => p.address === VOTER_B)!;
    expect(a.expectedWei).toBe(xdc(54));
    expect(a.stakePct).toBe(60);
    expect(b.expectedWei).toBe(xdc(36));
    expect(b.stakePct).toBe(40);
  });

  it('assigns the truncation remainder so shares sum exactly to the pool', () => {
    // 100 wei pool over 3 equal stakes: 33+33+33 = 99, 1 wei remainder.
    const dist = computeVoterDistribution('100', [
      { address: VOTER_A, stakeWei: '10' },
      { address: VOTER_B, stakeWei: '10' },
      { address: VOTER_C, stakeWei: '10' },
    ], 100);

    expect(dist!.voterPoolWei).toBe('100');
    const sum = dist!.payouts.reduce((acc, p) => acc + BigInt(p.expectedWei), 0n);
    expect(sum.toString()).toBe('100');
    // Tie on stake: the remainder goes to the first voter by address order.
    const byAddress = new Map(dist!.payouts.map((p) => [p.address, p.expectedWei]));
    expect(byAddress.get(VOTER_A)).toBe('34');
    expect(byAddress.get(VOTER_B)).toBe('33');
    expect(byAddress.get(VOTER_C)).toBe('33');
  });

  it('aggregates duplicate voter entries and ignores zero/invalid stakes', () => {
    const dist = computeVoterDistribution(xdc(100), [
      { address: VOTER_A, stakeWei: xdc(30) },
      { address: VOTER_A.toUpperCase().replace('0X', 'xdc'), stakeWei: xdc(30) }, // same voter
      { address: VOTER_B, stakeWei: '0' },
      { address: VOTER_C, stakeWei: 'garbage' },
    ]);

    expect(dist).not.toBeNull();
    expect(dist!.payouts).toHaveLength(1);
    const only = dist!.payouts[0]!;
    expect(only.address).toBe(VOTER_A);
    expect(only.stakeWei).toBe(xdc(60));
    expect(only.expectedWei).toBe(dist!.voterPoolWei);
  });

  it('returns null when there is nothing to distribute against', () => {
    expect(computeVoterDistribution(xdc(100), [])).toBeNull();
    expect(
      computeVoterDistribution(xdc(100), [{ address: VOTER_A, stakeWei: '0' }]),
    ).toBeNull();
    expect(
      computeVoterDistribution('not-wei', [{ address: VOTER_A, stakeWei: xdc(1) }]),
    ).toBeNull();
    expect(
      computeVoterDistribution(xdc(100), [{ address: VOTER_A, stakeWei: xdc(1) }], 0),
    ).toBeNull();
  });
});

describe('reward-reconciliation: auditVoterDistribution', () => {
  const dist = computeVoterDistribution(xdc(100), [
    { address: VOTER_A, stakeWei: xdc(600) },
    { address: VOTER_B, stakeWei: xdc(400) },
  ])!;

  it('passes when every voter is paid exactly their share', () => {
    const audit = auditVoterDistribution(
      dist,
      new Map([
        [VOTER_A, xdc(54)],
        [VOTER_B, xdc(36)],
      ]),
    );

    expect(audit.ok).toBe(true);
    expect(audit.matchedCount).toBe(2);
    expect(audit.underpaidCount).toBe(0);
    expect(audit.overpaidCount).toBe(0);
    expect(audit.missingCount).toBe(0);
    expect(audit.unexpectedCount).toBe(0);
    expect(audit.discrepancyWei).toBe('0');
    expect(audit.totalExpectedWei).toBe(dist.voterPoolWei);
    expect(audit.totalActualWei).toBe(xdc(90));
  });

  it('flags underpaid, overpaid and missing voters with an exact discrepancy', () => {
    const audit = auditVoterDistribution(
      dist,
      new Map([[VOTER_A, xdc(50)]]), // A short 4 XDC, B missing entirely
    );

    expect(audit.ok).toBe(false);
    expect(audit.underpaidCount).toBe(1);
    expect(audit.missingCount).toBe(1);
    expect(audit.discrepancyWei).toBe(xdc(40)); // 4 underpaid + 36 missing
    const a = audit.findings.find((f) => f.address === VOTER_A)!;
    expect(a.status).toBe('underpaid');
    expect(a.deltaWei).toBe((-4n * XDC).toString());
    const b = audit.findings.find((f) => f.address === VOTER_B)!;
    expect(b.status).toBe('missing');
    expect(b.actualWei).toBeNull();
  });

  it('flags payouts to addresses with no stake record as unexpected', () => {
    const audit = auditVoterDistribution(
      dist,
      new Map([
        [VOTER_A, xdc(54)],
        [VOTER_B, xdc(36)],
        [VOTER_C, xdc(5)],
      ]),
    );

    expect(audit.ok).toBe(false);
    expect(audit.unexpectedCount).toBe(1);
    expect(audit.discrepancyWei).toBe(xdc(5));
    expect(audit.totalActualWei).toBe(xdc(95));
    const c = audit.findings.find((f) => f.address === VOTER_C)!;
    expect(c.status).toBe('unexpected');
    expect(c.expectedWei).toBeNull();
  });

  it('honors a wei tolerance when matching payouts', () => {
    const audit = auditVoterDistribution(
      dist,
      new Map([
        [VOTER_A, (BigInt(xdc(54)) - 5n).toString()],
        [VOTER_B, (BigInt(xdc(36)) + 5n).toString()],
      ]),
      '10',
    );

    expect(audit.ok).toBe(true);
    expect(audit.matchedCount).toBe(2);
    expect(audit.discrepancyWei).toBe('0');
    expect(audit.toleranceWei).toBe('10');
  });

  it('ignores malformed actual payouts instead of throwing', () => {
    const audit = auditVoterDistribution(
      dist,
      new Map([
        [VOTER_A, 'garbage'],
        [VOTER_B, xdc(36)],
      ]),
    );

    expect(audit.missingCount).toBe(1);
    expect(audit.matchedCount).toBe(1);
  });
});

describe('reward-reconciliation: reconcilePayouts', () => {
  it('matches epochs where actual equals expected and sums the totals', () => {
    const report = reconcilePayouts([
      makeRow({ epoch: 11999 }),
      makeRow({ epoch: 12000 }),
    ]);

    expect(report.evaluatedEpochs).toBe(2);
    expect(report.unreconciledEpochs).toBe(0);
    expect(report.matchedCount).toBe(2);
    expect(report.shortfallCount).toBe(0);
    expect(report.surplusCount).toBe(0);
    expect(report.totalActualWei).toBe(xdc(200));
    expect(report.totalExpectedWei).toBe(xdc(200));
    expect(report.netDeltaWei).toBe('0');
    expect(report.discrepancyWei).toBe('0');
    expect(report.firstEpoch).toBe(11999);
    expect(report.lastEpoch).toBe(12000);
  });

  it('classifies shortfalls and surpluses with signed deltas', () => {
    const report = reconcilePayouts([
      makeRow({ epoch: 1, rewardWei: xdc(80) }), // 20% short
      makeRow({ epoch: 2, rewardWei: xdc(110) }), // 10% over
    ]);

    expect(report.shortfallCount).toBe(1);
    expect(report.surplusCount).toBe(1);
    expect(report.discrepancyWei).toBe(xdc(30));
    expect(report.netDeltaWei).toBe(xdc(10)); // expected 200 - actual 190
    const short = report.epochs.find((e) => e.epoch === 1)!;
    expect(short.status).toBe('shortfall');
    expect(short.deltaPct).toBe(-20);
    const over = report.epochs.find((e) => e.epoch === 2)!;
    expect(over.status).toBe('surplus');
    expect(over.deltaPct).toBe(10);
  });

  it('reports epochs without an expectation as unreconciled and excludes them from totals', () => {
    const report = reconcilePayouts([
      makeRow({ epoch: 1 }),
      makeRow({ epoch: 2, expectedRewardWei: null }),
      makeRow({ epoch: 3, rewardWei: 'garbage' }),
    ]);

    expect(report.evaluatedEpochs).toBe(1);
    expect(report.unreconciledEpochs).toBe(2);
    expect(report.matchedCount).toBe(1);
    expect(report.totalExpectedWei).toBe(xdc(100));
    expect(report.epochs.find((e) => e.epoch === 2)!.status).toBe('unreconciled');
    const malformed = report.epochs.find((e) => e.epoch === 3)!;
    expect(malformed.status).toBe('unreconciled');
    expect(malformed.actualXdc).toBeNull();
  });

  it('honors a wei tolerance when matching epochs', () => {
    const report = reconcilePayouts(
      [makeRow({ epoch: 1, rewardWei: (BigInt(xdc(100)) - 5n).toString() })],
      '10',
    );

    expect(report.matchedCount).toBe(1);
    expect(report.shortfallCount).toBe(0);
    expect(report.toleranceWei).toBe('10');
  });

  it('returns an empty report for no rows', () => {
    const report = reconcilePayouts([]);

    expect(report.evaluatedEpochs).toBe(0);
    expect(report.firstEpoch).toBeNull();
    expect(report.lastEpoch).toBeNull();
    expect(report.totalActualWei).toBe('0');
    expect(report.totalActualXdc).toBe('0');
    expect(report.epochs).toEqual([]);
  });
});
