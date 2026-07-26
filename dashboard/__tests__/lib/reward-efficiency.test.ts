import { describe, it, expect } from 'vitest';
import { computeRewardEfficiency } from '@/lib/reward-efficiency';
import { EPOCH_LENGTH, EpochReward } from '@/lib/reward-ledger';

const MN_A = '0x1111111111111111111111111111111111111111';

function makeRow(overrides: Partial<EpochReward> = {}): EpochReward {
  return {
    address: MN_A,
    epoch: 12000,
    checkpointBlock: 12000 * EPOCH_LENGTH,
    rewardWei: '100000000000000000000', // 100 XDC
    expectedRewardWei: '100000000000000000000',
    source: 'chain',
    ...overrides,
  };
}

describe('reward-efficiency: computeRewardEfficiency', () => {
  it('scores a perfect masternode at 100% (no missed signatures, no downtime)', () => {
    const eff = computeRewardEfficiency([
      makeRow({ epoch: 11998 }),
      makeRow({ epoch: 11999 }),
      makeRow({ epoch: 12000 }),
    ]);

    expect(eff.efficiencyPct).toBe(100);
    expect(eff.realizedWei).toBe('300000000000000000000');
    expect(eff.theoreticalWei).toBe('300000000000000000000');
    expect(eff.realizedXdc).toBe('300');
    expect(eff.loss.totalWei).toBe('0');
    expect(eff.loss.missedSignatureEpochs).toBe(0);
    expect(eff.loss.downtimeEpochs).toBe(0);
    expect(eff.evaluatedEpochs).toBe(3);
    expect(eff.unevaluatedEpochs).toBe(0);
    expect(eff.firstEpoch).toBe(11998);
    expect(eff.lastEpoch).toBe(12000);
  });

  it('attributes partial-epoch losses to missed signatures', () => {
    const eff = computeRewardEfficiency([
      makeRow({ epoch: 1, rewardWei: '83000000000000000000' }), // 17 XDC gap
      makeRow({ epoch: 2 }), // full
    ]);

    expect(eff.efficiencyPct).toBe(91.5);
    expect(eff.loss.missedSignaturesWei).toBe('17000000000000000000');
    expect(eff.loss.missedSignaturesXdc).toBe('17');
    expect(eff.loss.missedSignatureEpochs).toBe(1);
    expect(eff.loss.downtimeWei).toBe('0');
    expect(eff.loss.downtimeEpochs).toBe(0);
  });

  it('attributes zero-reward epochs to downtime', () => {
    const eff = computeRewardEfficiency([
      makeRow({ epoch: 1, rewardWei: '0' }),
      makeRow({ epoch: 2 }),
    ]);

    expect(eff.efficiencyPct).toBe(50);
    expect(eff.loss.downtimeWei).toBe('100000000000000000000');
    expect(eff.loss.downtimeXdc).toBe('100');
    expect(eff.loss.downtimeEpochs).toBe(1);
    expect(eff.loss.missedSignaturesWei).toBe('0');
  });

  it('splits a mixed gap so attribution sums to the total loss', () => {
    const eff = computeRewardEfficiency([
      makeRow({ epoch: 1, rewardWei: '50000000000000000000' }), // 50 missed-sig
      makeRow({ epoch: 2, rewardWei: '0' }), // 100 downtime
      makeRow({ epoch: 3 }), // full
    ]);

    expect(eff.realizedWei).toBe('150000000000000000000');
    expect(eff.theoreticalWei).toBe('300000000000000000000');
    expect(eff.efficiencyPct).toBe(50);
    expect(eff.loss.totalWei).toBe('150000000000000000000');
    expect(
      BigInt(eff.loss.missedSignaturesWei) + BigInt(eff.loss.downtimeWei),
    ).toBe(BigInt(eff.loss.totalWei));
    expect(eff.loss.missedSignatureEpochs).toBe(1);
    expect(eff.loss.downtimeEpochs).toBe(1);
  });

  it('excludes rows without an expectation from the score', () => {
    const eff = computeRewardEfficiency([
      makeRow({ epoch: 1 }), // evaluated
      makeRow({ epoch: 2, expectedRewardWei: null, rewardWei: '1' }), // unevaluated
    ]);

    expect(eff.evaluatedEpochs).toBe(1);
    expect(eff.unevaluatedEpochs).toBe(1);
    expect(eff.efficiencyPct).toBe(100);
    // The unevaluated row's reward must not leak into realized.
    expect(eff.realizedWei).toBe('100000000000000000000');
  });

  it('tolerates over-performance (efficiency can exceed 100%)', () => {
    const eff = computeRewardEfficiency([
      makeRow({ rewardWei: '120000000000000000000' }),
    ]);

    expect(eff.efficiencyPct).toBe(120);
    expect(eff.loss.totalWei).toBe('0');
  });

  it('returns a null score without a theoretical baseline', () => {
    const empty = computeRewardEfficiency([]);
    expect(empty.efficiencyPct).toBeNull();
    expect(empty.evaluatedEpochs).toBe(0);
    expect(empty.firstEpoch).toBeNull();
    expect(empty.lastEpoch).toBeNull();
    expect(empty.loss.totalWei).toBe('0');

    const zeroExpected = computeRewardEfficiency([
      makeRow({ rewardWei: '0', expectedRewardWei: '0' }),
    ]);
    expect(zeroExpected.efficiencyPct).toBeNull();
  });

  it('treats malformed wei strings as unevaluated (hostile rows)', () => {
    const eff = computeRewardEfficiency([
      makeRow({ epoch: 1, rewardWei: 'not-a-number' }),
      makeRow({ epoch: 2, expectedRewardWei: '0xZZZ' }),
      makeRow({ epoch: 3 }),
    ]);

    expect(eff.evaluatedEpochs).toBe(1);
    expect(eff.unevaluatedEpochs).toBe(2);
    expect(eff.efficiencyPct).toBe(100);
    // Epoch range still covers all rows, evaluated or not.
    expect(eff.firstEpoch).toBe(1);
    expect(eff.lastEpoch).toBe(3);
  });

  it('rounds the score to 2 decimals in basis-point arithmetic', () => {
    const eff = computeRewardEfficiency([
      makeRow({ rewardWei: '1', expectedRewardWei: '3' }),
    ]);
    expect(eff.efficiencyPct).toBe(33.33);
  });
});
