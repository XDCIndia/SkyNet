/**
 * lib/xdpos-panel.ts — #913 phase 2 (XDPoS consensus panel).
 *
 * Pure-function tests only (no jsdom in this project). Mainnet reference
 * values verified against production on 2026-07-31: epochLength 900,
 * masternodeCount 108, quorum 73 (2/3 of 108 + 1), and
 * skynet.masternode_snapshots' latest epoch (117277) agreeing with
 * floor(105549903 / 900) = 117277.
 */
import { describe, it, expect } from 'vitest';
import {
  chainParamSource,
  computeEpochProgress,
  crossCheckEpoch,
  quorumPanelInfo,
  validatorSetForChain,
  deriveQuorumThreshold,
  liveQuorumFromRpcResult,
  MASTERNODE_SNAPSHOT_CHAIN_ID,
  QC_UNMEASURED_REASON,
  VALIDATOR_SET_UNMEASURED_REASON,
  isZeroAddress,
  ZERO_ADDRESS,
  deriveObservedProducerSet,
  OBSERVED_PRODUCER_BASIS_NOTE,
  missedRoundsFromRpcResult,
  networkConsensusConfigFromRpcResult,
  crossCheckEpochLength,
  resolveEpochLength,
  v2BlockFromRpcResult,
  normalizePaddedAddress,
  deriveTimeoutRate,
  truncateValidatorAddress,
  matchValidatorToCoinbase,
  COINBASE_MATCH_CAVEAT,
  deriveObservedRotation,
  OBSERVED_ROTATION_BASIS_NOTE,
  type ValidatorSetCounts,
  type NetworkConsensusConfig,
} from '@/lib/xdpos-panel';
import { unmeasured } from '@/lib/measured-contract';

describe('chainParamSource (#913 phase 2)', () => {
  it('labels chain 50 registry_verified — live-confirmed against its own chain', () => {
    expect(chainParamSource(50)).toBe('registry_verified');
  });

  it('labels 51, 5151 and 34093 registry_unverified — a REGISTRY entry exists but its constants were never confirmed for that chain', () => {
    expect(chainParamSource(51)).toBe('registry_unverified');
    expect(chainParamSource(5151)).toBe('registry_unverified');
    expect(chainParamSource(34093)).toBe('registry_unverified');
  });

  it('34093 does NOT report as registry_verified — the adversarial-pass finding this change fixes', () => {
    expect(chainParamSource(34093)).not.toBe('registry_verified');
    expect(chainParamSource(34093)).toBe('registry_unverified');
  });

  it('labels chain 20931 (no registry entry) as assumed_default', () => {
    expect(chainParamSource(20931)).toBe('assumed_default');
  });

  it('labels any unrecognized chain id as assumed_default', () => {
    expect(chainParamSource(999999)).toBe('assumed_default');
  });
});

describe('computeEpochProgress', () => {
  it('matches the measured mainnet epoch (117277 at block 105549903, epochLength 900)', () => {
    const progress = computeEpochProgress({ blockNumber: 105549903, epochLength: 900 });
    expect(progress.epoch).toBe(117277);
    expect(progress.epochStartBlock).toBe(117277 * 900);
    expect(progress.blockInEpoch).toBe(105549903 - 117277 * 900);
    expect(progress.blocksRemaining).toBe(900 - progress.blockInEpoch);
    expect(progress.progressFraction).toBeCloseTo(progress.blockInEpoch / 900, 10);
  });

  it('computes chain 20931 (no registry entry, assumed epochLength 900) at block 17558', () => {
    const progress = computeEpochProgress({ blockNumber: 17558, epochLength: 900 });
    expect(progress.epoch).toBe(19);
    expect(progress.blockInEpoch).toBe(17558 - 19 * 900);
    expect(progress.blockInEpoch).toBe(458);
  });

  it('is exact at an epoch boundary (blockInEpoch 0, progressFraction 0)', () => {
    const progress = computeEpochProgress({ blockNumber: 1800, epochLength: 900 });
    expect(progress.epoch).toBe(2);
    expect(progress.blockInEpoch).toBe(0);
    expect(progress.progressFraction).toBe(0);
    expect(progress.blocksRemaining).toBe(900);
  });
});

describe('crossCheckEpoch — reconciles rather than picking one', () => {
  it('is not_applicable for any chain other than the masternode-snapshot chain', () => {
    const result = crossCheckEpoch({ chainId: 20931, derivedEpoch: 19, measuredEpoch: 117277 });
    expect(result.status).toBe('not_applicable');
    expect(result.measuredEpoch).toBeNull();
    expect(result.note).toContain(String(MASTERNODE_SNAPSHOT_CHAIN_ID));
  });

  it('is not_applicable when masternode_snapshots has no rows yet, even on chain 50', () => {
    const result = crossCheckEpoch({ chainId: 50, derivedEpoch: 117277, measuredEpoch: null });
    expect(result.status).toBe('not_applicable');
  });

  it('agrees when the registry-derived epoch matches the measured one on chain 50', () => {
    const result = crossCheckEpoch({ chainId: 50, derivedEpoch: 117277, measuredEpoch: 117277 });
    expect(result.status).toBe('agree');
    expect(result.measuredEpoch).toBe(117277);
  });

  it('surfaces a disagreement rather than silently preferring either value', () => {
    const result = crossCheckEpoch({ chainId: 50, derivedEpoch: 117277, measuredEpoch: 117200 });
    expect(result.status).toBe('disagree');
    expect(result.derivedEpoch).toBe(117277);
    expect(result.measuredEpoch).toBe(117200);
    expect(result.note).toContain('117277');
    expect(result.note).toContain('117200');
  });
});

describe('quorumPanelInfo — labelled constant, never a measurement', () => {
  it('labels chain 50 registry_verified with the mainnet reference values', () => {
    const info = quorumPanelInfo(50);
    expect(info.source).toBe('registry_verified');
    expect(info.epochLength).toBe(900);
    expect(info.masternodeCount).toBe(108);
    expect(info.quorum).toBe(73);
  });

  it('labels chain 51 registry_unverified — a registry entry exists but is not confirmed for Apothem itself', () => {
    const info = quorumPanelInfo(51);
    expect(info.source).toBe('registry_unverified');
  });

  it('labels chain 34093 registry_unverified, never registry_verified', () => {
    const info = quorumPanelInfo(34093);
    expect(info.source).toBe('registry_unverified');
    expect(info.source).not.toBe('registry_verified');
  });

  it('labels chain 20931 as assumed_default, carrying the same fallback numbers', () => {
    const info = quorumPanelInfo(20931);
    expect(info.source).toBe('assumed_default');
    expect(info.epochLength).toBe(900);
    expect(info.masternodeCount).toBe(108);
    expect(info.quorum).toBe(73);
  });

  it('observed QC signatures are always unmeasured, with a reason naming the actual cause', () => {
    for (const chainId of [50, 51, 20931, 34093]) {
      const info = quorumPanelInfo(chainId);
      expect(info.observedQuorum.measured).toBe(false);
      if (!info.observedQuorum.measured) {
        expect(info.observedQuorum.reason).toBe(QC_UNMEASURED_REASON);
        expect(info.observedQuorum.reason).toContain('qc_metrics');
      }
    }
  });
});

describe('validatorSetForChain — real on mainnet, unmeasured everywhere else', () => {
  const counts: ValidatorSetCounts = { active: 108, standby: 209, penalized: 6, epoch: 117277, asOf: '2026-07-31T02:23:26Z' };

  it('is measured for chain 50 when counts are available', () => {
    const result = validatorSetForChain(50, counts);
    expect(result.measured).toBe(true);
    if (result.measured) {
      expect(result.value).toEqual(counts);
    }
  });

  it('is unmeasured for chain 50 when the collector has no rows yet', () => {
    const result = validatorSetForChain(50, null);
    expect(result.measured).toBe(false);
  });

  it('is unmeasured for chain 20931 even if a caller mistakenly passed counts (defence in depth)', () => {
    const result = validatorSetForChain(20931, counts);
    expect(result.measured).toBe(false);
    if (!result.measured) {
      expect(result.reason).toBe(VALIDATOR_SET_UNMEASURED_REASON);
      expect(result.reason).toContain('chain_id');
    }
  });

  it('is unmeasured for chain 34093 (has a registry entry, but is still not the masternode-snapshot chain)', () => {
    const result = validatorSetForChain(34093, null);
    expect(result.measured).toBe(false);
  });
});

describe('deriveQuorumThreshold — floor(2n/3)+1, #921', () => {
  it('matches the mainnet registry constant: 108 masternodes -> 73', () => {
    expect(deriveQuorumThreshold(108)).toBe(73);
  });

  it('matches #921\'s own arithmetic for Apothem\'s real active set: 25 masternodes -> 17', () => {
    expect(deriveQuorumThreshold(25)).toBe(17);
  });

  it('is not the same formula as ceil(2n/3) — the two disagree at n=108 (72 vs 73)', () => {
    const ceilFormula = Math.ceil((2 * 108) / 3);
    expect(ceilFormula).toBe(72);
    expect(deriveQuorumThreshold(108)).not.toBe(ceilFormula);
  });
});

describe('liveQuorumFromRpcResult — #921 live measurement, never a registry fallback', () => {
  it('measures Apothem\'s real set (25 active / 7 standby / 17 penalized) and does NOT render 108', () => {
    const result = liveQuorumFromRpcResult(51, {
      Number: 84906512,
      Epoch: 95051,
      Masternodes: new Array(25).fill('0x' + 'aa'.repeat(20)),
      Standbynodes: new Array(7).fill('0x' + 'bb'.repeat(20)),
      Penalty: new Array(17).fill('0x' + 'cc'.repeat(20)),
      Error: null,
    });

    expect(result.measured).toBe(true);
    if (result.measured) {
      expect(result.value.masternodeCount).toBe(25);
      expect(result.value.masternodeCount).not.toBe(108);
      expect(result.value.quorum).toBe(17);
      expect(result.value.quorum).not.toBe(73);
      expect(result.value.standby).toBe(7);
      expect(result.value.penalized).toBe(17);
      expect(result.value.blockNumber).toBe(84906512);
      expect(result.value.epoch).toBe(95051);
    }
  });

  it('measures mainnet\'s real set (108 active) matching the verified registry constant', () => {
    const result = liveQuorumFromRpcResult(50, {
      Number: 105555016,
      Epoch: undefined as unknown as number,
      Masternodes: new Array(108).fill('0x' + 'dd'.repeat(20)),
      Standbynodes: new Array(210).fill('0x' + 'ee'.repeat(20)),
      Penalty: new Array(5).fill('0x' + 'ff'.repeat(20)),
    });

    expect(result.measured).toBe(true);
    if (result.measured) {
      expect(result.value.masternodeCount).toBe(108);
      expect(result.value.quorum).toBe(73);
      expect(result.value.epoch).toBeNull(); // Epoch absent from the raw mainnet response — never fabricated
    }
  });

  it('is unmeasured (never a registry fallback) when the result is null/missing', () => {
    const result = liveQuorumFromRpcResult(51, null);
    expect(result.measured).toBe(false);
    if (!result.measured) {
      expect(result.reason).toContain('no result');
      expect(result.reason.toLowerCase()).not.toContain('not available');
      expect(result.reason.toLowerCase()).not.toContain('no data');
    }
  });

  it('is unmeasured when the RPC reports an XDPoS-level Error field', () => {
    const result = liveQuorumFromRpcResult(51, { Error: 'not ready' } as any);
    expect(result.measured).toBe(false);
    if (!result.measured) {
      expect(result.reason).toContain('not ready');
    }
  });

  it('is unmeasured when Masternodes is missing/malformed rather than defaulting to 0', () => {
    const result = liveQuorumFromRpcResult(51, { Number: 100, Standbynodes: [] } as any);
    expect(result.measured).toBe(false);
    if (!result.measured) {
      expect(result.reason).toContain('Masternodes array');
    }
  });

  it('is unmeasured when Number is non-numeric', () => {
    const result = liveQuorumFromRpcResult(51, { Number: 'not-a-number', Masternodes: ['0x' + 'aa'.repeat(20)] } as any);
    expect(result.measured).toBe(false);
    if (!result.measured) {
      expect(result.reason).toContain('non-numeric');
    }
  });

  it('is unmeasured for an implausible empty active set rather than reporting 0 masternodes', () => {
    const result = liveQuorumFromRpcResult(51, { Number: 100, Masternodes: [] } as any);
    expect(result.measured).toBe(false);
  });

  it('defaults standby/penalized to 0 when those arrays are absent, but still measures', () => {
    const result = liveQuorumFromRpcResult(51, { Number: 100, Masternodes: ['0x' + 'aa'.repeat(20)] } as any);
    expect(result.measured).toBe(true);
    if (result.measured) {
      expect(result.value.standby).toBe(0);
      expect(result.value.penalized).toBe(0);
    }
  });
});

describe('isZeroAddress (#935)', () => {
  it('is true for the canonical zero address', () => {
    expect(isZeroAddress(ZERO_ADDRESS)).toBe(true);
    expect(isZeroAddress('0x0000000000000000000000000000000000000000')).toBe(true);
  });

  it('is true case-insensitively', () => {
    expect(isZeroAddress(ZERO_ADDRESS.toUpperCase())).toBe(true);
  });

  it('is false for a real address, null, undefined and the empty string', () => {
    expect(isZeroAddress('0x951312719a8a501336ddd0fd2fdf4cd199733157')).toBe(false);
    expect(isZeroAddress(null)).toBe(false);
    expect(isZeroAddress(undefined)).toBe(false);
    expect(isZeroAddress('')).toBe(false);
  });
});

// ===========================================================================
// #935 — deriveObservedProducerSet. The chain 747 shape from the epic: 4
// real producers (3,665 / 3,604 / 3,600 / 3,599 blocks) plus 602 blocks
// mined by the zero address, which must never be counted as a 5th producer.
// ===========================================================================
describe('deriveObservedProducerSet (#935)', () => {
  const CHAIN_747_PRODUCERS = [
    { miner: '0x951312719a8a501336ddd0fd2fdf4cd199733157', blocks: 3665 },
    { miner: '0xcdf377d06cd26a6db8d2e00ae46662e6421e148c', blocks: 3604 },
    { miner: '0x70f2c2aa31d12eda0cfe8015eeecffbb0deb87b2', blocks: 3600 },
    { miner: '0x476ad27b00ab81391abf28d1df1e874880790763', blocks: 3599 },
  ];

  it('derives 4 real producers -> quorum 3 of 4, matching deriveQuorumThreshold(4)', () => {
    const result = deriveObservedProducerSet({
      chainId: 747,
      producerCounts: CHAIN_747_PRODUCERS,
      windowStartBlock: 1,
      windowEndBlock: 13491,
    });
    expect(result.measured).toBe(true);
    if (result.measured) {
      expect(result.value.producers).toHaveLength(4);
      expect(result.value.quorum).toBe(3);
      expect(result.value.quorum).toBe(deriveQuorumThreshold(4));
      expect(result.value.quorum).not.toBe(73);
    }
  });

  it('excludes a zero-address row even though a naive COUNT(DISTINCT miner) would have made it a 5th producer', () => {
    const withZero = [...CHAIN_747_PRODUCERS, { miner: ZERO_ADDRESS, blocks: 602 }];
    const result = deriveObservedProducerSet({
      chainId: 747,
      producerCounts: withZero,
      windowStartBlock: 1,
      windowEndBlock: 13491,
    });
    expect(result.measured).toBe(true);
    if (result.measured) {
      // 4, not 5 — the naive count the epic explicitly warns against.
      expect(result.value.producers).toHaveLength(4);
      expect(result.value.producers.some((p) => p.miner === ZERO_ADDRESS)).toBe(false);
      expect(result.value.quorum).toBe(3);
    }
  });

  it('excludes the zero address case-insensitively (defence in depth)', () => {
    const result = deriveObservedProducerSet({
      chainId: 747,
      producerCounts: [...CHAIN_747_PRODUCERS, { miner: ZERO_ADDRESS.toUpperCase(), blocks: 602 }],
      windowStartBlock: 1,
      windowEndBlock: 13491,
    });
    expect(result.measured).toBe(true);
    if (result.measured) expect(result.value.producers).toHaveLength(4);
  });

  it('excludes null/blank miner rows and non-positive block counts', () => {
    const result = deriveObservedProducerSet({
      chainId: 747,
      producerCounts: [
        ...CHAIN_747_PRODUCERS,
        { miner: null, blocks: 5 },
        { miner: '', blocks: 5 },
        { miner: '0xghost000000000000000000000000000000ghost', blocks: 0 },
      ],
      windowStartBlock: 1,
      windowEndBlock: 13491,
    });
    expect(result.measured).toBe(true);
    if (result.measured) expect(result.value.producers).toHaveLength(4);
  });

  it('sorts producers most-productive first', () => {
    const result = deriveObservedProducerSet({
      chainId: 747,
      producerCounts: CHAIN_747_PRODUCERS,
      windowStartBlock: 1,
      windowEndBlock: 13491,
    });
    expect(result.measured).toBe(true);
    if (result.measured) {
      expect(result.value.producers[0]!.miner).toBe('0x951312719a8a501336ddd0fd2fdf4cd199733157');
      expect(result.value.producers[0]!.blocks).toBe(3665);
      expect(result.value.producers[3]!.blocks).toBe(3599);
    }
  });

  it('lowercases producer addresses in the result', () => {
    const result = deriveObservedProducerSet({
      chainId: 747,
      producerCounts: [{ miner: '0xABCDEF0000000000000000000000000000000123', blocks: 10 }],
      windowStartBlock: 1,
      windowEndBlock: 100,
    });
    expect(result.measured).toBe(true);
    if (result.measured) expect(result.value.producers[0]!.miner).toBe('0xabcdef0000000000000000000000000000000123');
  });

  it('is unmeasured, naming the sample window, when nothing non-zero was observed', () => {
    const result = deriveObservedProducerSet({
      chainId: 20250,
      producerCounts: [{ miner: ZERO_ADDRESS, blocks: 40 }],
      windowStartBlock: 100,
      windowEndBlock: 200,
    });
    expect(result.measured).toBe(false);
    if (!result.measured) {
      expect(result.reason).toContain('20250');
      expect(result.reason).toContain('100');
      expect(result.reason).toContain('200');
      expect(result.reason.toLowerCase()).not.toContain('not available');
      expect(result.reason.toLowerCase()).not.toContain('no data');
    }
  });

  it('is unmeasured when producerCounts is empty', () => {
    const result = deriveObservedProducerSet({
      chainId: 999999,
      producerCounts: [],
      windowStartBlock: 1,
      windowEndBlock: 1,
    });
    expect(result.measured).toBe(false);
  });

  it('OBSERVED_PRODUCER_BASIS_NOTE states the lower-bound caveat and explicitly disclaims the on-chain registry', () => {
    expect(OBSERVED_PRODUCER_BASIS_NOTE.toLowerCase()).toContain('lower bound');
    expect(OBSERVED_PRODUCER_BASIS_NOTE.toLowerCase()).toContain('not the on-chain masternode list');
    expect(OBSERVED_PRODUCER_BASIS_NOTE.toLowerCase()).toContain('not a live rpc read');
  });
});

// ===========================================================================
// #942 part 2 — deriveObservedRotation. The chain 747 shape from the issue:
// a perfect 4-cycle (0x476a -> 0xcdf3 -> 0x9513 -> 0x70f2) repeated three
// times without deviation over the last 12 blocks (live-verified again
// 2026-08-01 at a later height: still a clean, unbroken 4-cycle).
// ===========================================================================
describe('deriveObservedRotation (#942 part 2)', () => {
  // Oldest-first would be 16414..16425; supplied newest-first here (the
  // shape a `ORDER BY number DESC` query returns) to prove the function
  // sorts internally rather than assuming caller order.
  const CHAIN_747_CLEAN_CYCLE = [
    { number: 16425, miner: '0x476ad27b00ab81391abf28d1df1e874880790763' },
    { number: 16424, miner: '0x951312719a8a501336ddd0fd2fdf4cd199733157' },
    { number: 16423, miner: '0xcdf377d06cd26a6db8d2e00ae46662e6421e148c' },
    { number: 16422, miner: '0x70f2c2aa31d12eda0cfe8015eeecffbb0deb87b2' },
    { number: 16421, miner: '0x476ad27b00ab81391abf28d1df1e874880790763' },
    { number: 16420, miner: '0x951312719a8a501336ddd0fd2fdf4cd199733157' },
    { number: 16419, miner: '0xcdf377d06cd26a6db8d2e00ae46662e6421e148c' },
    { number: 16418, miner: '0x70f2c2aa31d12eda0cfe8015eeecffbb0deb87b2' },
    { number: 16417, miner: '0x476ad27b00ab81391abf28d1df1e874880790763' },
    { number: 16416, miner: '0x951312719a8a501336ddd0fd2fdf4cd199733157' },
    { number: 16415, miner: '0xcdf377d06cd26a6db8d2e00ae46662e6421e148c' },
    { number: 16414, miner: '0x70f2c2aa31d12eda0cfe8015eeecffbb0deb87b2' },
  ];

  it('establishes a 4-address cycle, oldest-first, and reports 3 full cycles with zero deviations', () => {
    const result = deriveObservedRotation({
      chainId: 747,
      samples: CHAIN_747_CLEAN_CYCLE,
      windowStartBlock: 16414,
      windowEndBlock: 16425,
    });
    expect(result.measured).toBe(true);
    if (result.measured) {
      // Established oldest-first: block 16414 is 0x70f2 (first seen), then
      // 16415 0xcdf3, 16416 0x9513, 16417 0x476a — the FIRST occurrence of
      // each of the 4 distinct addresses, read forward in time.
      expect(result.value.cycle).toEqual([
        '0x70f2c2aa31d12eda0cfe8015eeecffbb0deb87b2',
        '0xcdf377d06cd26a6db8d2e00ae46662e6421e148c',
        '0x951312719a8a501336ddd0fd2fdf4cd199733157',
        '0x476ad27b00ab81391abf28d1df1e874880790763',
      ]);
      expect(result.value.cycleLength).toBe(4);
      expect(result.value.samplesConsidered).toBe(12);
      expect(result.value.fullCyclesObserved).toBe(3);
      expect(result.value.deviations).toEqual([]);
    }
  });

  it('flags a block whose producer breaks the established cycle', () => {
    // Block 16418 should be 0x70f2 per the established cycle; swap it for
    // 0xcdf3 instead (an out-of-turn producer).
    const withDeviation = CHAIN_747_CLEAN_CYCLE.map((s) =>
      s.number === 16418 ? { ...s, miner: '0xcdf377d06cd26a6db8d2e00ae46662e6421e148c' } : s
    );
    const result = deriveObservedRotation({
      chainId: 747,
      samples: withDeviation,
      windowStartBlock: 16414,
      windowEndBlock: 16425,
    });
    expect(result.measured).toBe(true);
    if (result.measured) {
      expect(result.value.deviations).toHaveLength(1);
      expect(result.value.deviations[0]).toEqual({
        number: 16418,
        expectedMiner: '0x70f2c2aa31d12eda0cfe8015eeecffbb0deb87b2',
        actualMiner: '0xcdf377d06cd26a6db8d2e00ae46662e6421e148c',
      });
    }
  });

  it('excludes zero-address blocks case-insensitively, same posture as deriveObservedProducerSet', () => {
    const withGapBlocks = [...CHAIN_747_CLEAN_CYCLE, { number: 16413, miner: ZERO_ADDRESS.toUpperCase() }];
    const result = deriveObservedRotation({
      chainId: 747,
      samples: withGapBlocks,
      windowStartBlock: 16413,
      windowEndBlock: 16425,
    });
    expect(result.measured).toBe(true);
    if (result.measured) expect(result.value.samplesConsidered).toBe(12);
  });

  it('is unmeasured, naming the window, with fewer than 2 non-zero-address samples', () => {
    const result = deriveObservedRotation({
      chainId: 20250,
      samples: [{ number: 100, miner: '0xabc0000000000000000000000000000000000d' }],
      windowStartBlock: 1,
      windowEndBlock: 100,
    });
    expect(result.measured).toBe(false);
    if (!result.measured) {
      expect(result.reason).toContain('20250');
      expect(result.reason).toContain('1');
      expect(result.reason).toContain('100');
    }
  });

  it('is unmeasured with zero real samples', () => {
    const result = deriveObservedRotation({
      chainId: 20250,
      samples: [{ number: 1, miner: ZERO_ADDRESS }],
      windowStartBlock: 1,
      windowEndBlock: 1,
    });
    expect(result.measured).toBe(false);
  });

  it('sorts by number ascending internally regardless of input order', () => {
    const shuffled = [...CHAIN_747_CLEAN_CYCLE].reverse();
    const result = deriveObservedRotation({
      chainId: 747,
      samples: shuffled,
      windowStartBlock: 16414,
      windowEndBlock: 16425,
    });
    expect(result.measured).toBe(true);
    if (result.measured) {
      // Same cycle regardless of input order — established from the
      // OLDEST blocks (16414-16417), not whatever order the array arrived in.
      expect(result.value.cycle[0]).toBe('0x70f2c2aa31d12eda0cfe8015eeecffbb0deb87b2');
    }
  });

  it('never predicts a "next" validator — the returned shape has no such field', () => {
    const result = deriveObservedRotation({
      chainId: 747,
      samples: CHAIN_747_CLEAN_CYCLE,
      windowStartBlock: 16414,
      windowEndBlock: 16425,
    });
    expect(result.measured).toBe(true);
    if (result.measured) {
      expect(Object.keys(result.value).sort()).toEqual(
        [
          'chainId',
          'cycle',
          'cycleLength',
          'deviations',
          'fullCyclesObserved',
          'samplesConsidered',
          'windowEndBlock',
          'windowStartBlock',
        ].sort()
      );
      expect((result.value as unknown as Record<string, unknown>).nextValidator).toBeUndefined();
      expect((result.value as unknown as Record<string, unknown>).next).toBeUndefined();
    }
  });

  it('OBSERVED_ROTATION_BASIS_NOTE states all three caveats: not the schedule, absent-is-invisible, cycle length is inferred', () => {
    const note = OBSERVED_ROTATION_BASIS_NOTE.toLowerCase();
    expect(note).toContain('not the on-chain validator schedule');
    expect(note).toContain('invisible');
    expect(note).toContain('inference');
    expect(note).toContain('never used to predict the next validator');
  });
});

// ===========================================================================
// #941 — missed rounds, measured epoch/period, round + commit status +
// derived timeout rate. Reference values from the issue's own live probe
// (2026-07-31): EpochRound 25501500, EpochBlockNumber 105573739, 2 missed
// rounds (0x24c0832d9df8189166d8e4e2cedc40ad69077b17,
// 0xa451235cb2284dda8942a16aead3eb494b46d508), ConsensusConfigs {period: 2,
// epoch: 900}, v2 block Number 105574202 / Round 25501965 / Committed false.
// ===========================================================================

describe('missedRoundsFromRpcResult (#941) — the core "zero vs unknown" distinction', () => {
  it('measures the real 2-missed-round epoch from the issue\'s own probe', () => {
    const result = missedRoundsFromRpcResult(50, {
      EpochRound: 25501500,
      EpochBlockNumber: 105573739,
      MissedRounds: [
        { Round: 25501499, Miner: '0x24c0832d9df8189166d8e4e2cedc40ad69077b17' },
        { Round: 25501498, Miner: '0xa451235cb2284dda8942a16aead3eb494b46d508' },
      ],
    });
    expect(result.measured).toBe(true);
    if (result.measured) {
      expect(result.value.epochRound).toBe(25501500);
      expect(result.value.epochBlockNumber).toBe(105573739);
      expect(result.value.missedCount).toBe(2);
      expect(result.value.byValidator).toHaveLength(2);
      expect(result.value.byValidator.every((v) => v.missed === 1)).toBe(true);
      expect(result.value.byValidator.map((v) => v.miner)).toContain('0x24c0832d9df8189166d8e4e2cedc40ad69077b17');
    }
  });

  it('CRITICAL: an empty MissedRounds array is a REAL measured zero, not unmeasured', () => {
    const result = missedRoundsFromRpcResult(51, {
      EpochRound: 100,
      EpochBlockNumber: 90000,
      MissedRounds: [],
    });
    expect(result.measured).toBe(true);
    if (result.measured) {
      expect(result.value.missedCount).toBe(0);
      expect(result.value.byValidator).toHaveLength(0);
    }
  });

  it('CRITICAL (live-verified 2026-08-01 against both mainnet and Apothem): MissedRounds: null is ALSO a real measured zero, not unmeasured — the chain\'s actual shape for "nothing to report", not [] as originally assumed', () => {
    const result = missedRoundsFromRpcResult(50, {
      EpochRound: 25502400,
      EpochBlockNumber: 105574635,
      MissedRounds: null,
    });
    expect(result.measured).toBe(true);
    if (result.measured) {
      expect(result.value.missedCount).toBe(0);
      expect(result.value.byValidator).toHaveLength(0);
      expect(result.value.epochRound).toBe(25502400);
    }
  });

  it('a MissedRounds field missing entirely (undefined) is likewise a measured zero, not unmeasured', () => {
    const result = missedRoundsFromRpcResult(50, { EpochRound: 100, EpochBlockNumber: 90000 } as any);
    expect(result.measured).toBe(true);
    if (result.measured) expect(result.value.missedCount).toBe(0);
  });

  it('is unmeasured (never a fallback to zero) when MissedRounds is present but the WRONG TYPE — genuinely malformed, unlike null', () => {
    const result = missedRoundsFromRpcResult(50, {
      EpochRound: 100,
      EpochBlockNumber: 90000,
      MissedRounds: 'not-an-array-or-null',
    } as any);
    expect(result.measured).toBe(false);
    if (!result.measured) {
      expect(result.reason).toContain('MissedRounds');
      expect(result.reason.toLowerCase()).not.toContain('not available');
      expect(result.reason.toLowerCase()).not.toContain('no data');
    }
  });

  it('the measured-zero (real absence of misses) and unmeasured (malformed response) shapes are structurally distinguishable', () => {
    const zero = missedRoundsFromRpcResult(50, { EpochRound: 1, EpochBlockNumber: 900, MissedRounds: null });
    const malformed = missedRoundsFromRpcResult(50, { EpochRound: 1, EpochBlockNumber: 900, MissedRounds: 42 } as any);
    expect(zero.measured).not.toBe(malformed.measured);
    expect(zero.measured).toBe(true);
    expect(malformed.measured).toBe(false);
  });

  it('aggregates multiple missed rounds by the same validator, sorted most-missed first', () => {
    const result = missedRoundsFromRpcResult(50, {
      EpochRound: 100,
      EpochBlockNumber: 90000,
      MissedRounds: [
        { Round: 97, Miner: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
        { Round: 98, Miner: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
        { Round: 99, Miner: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
      ],
    });
    expect(result.measured).toBe(true);
    if (result.measured) {
      expect(result.value.missedCount).toBe(3);
      expect(result.value.byValidator[0]).toEqual({ miner: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', missed: 2 });
      expect(result.value.byValidator[1]).toEqual({ miner: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', missed: 1 });
    }
  });

  it('lowercases miner addresses', () => {
    const result = missedRoundsFromRpcResult(50, {
      EpochRound: 1,
      EpochBlockNumber: 900,
      MissedRounds: [{ Round: 1, Miner: '0xABCDEF0000000000000000000000000000000123' }],
    });
    expect(result.measured).toBe(true);
    if (result.measured) expect(result.value.byValidator[0]!.miner).toBe('0xabcdef0000000000000000000000000000000123');
  });

  it('skips malformed individual entries (missing Round/Miner) rather than rejecting the whole response', () => {
    const result = missedRoundsFromRpcResult(50, {
      EpochRound: 1,
      EpochBlockNumber: 900,
      MissedRounds: [
        { Round: 1, Miner: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
        { Round: 'not-a-number', Miner: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
        { Round: 2 },
        null,
      ],
    });
    expect(result.measured).toBe(true);
    if (result.measured) expect(result.value.missedCount).toBe(1);
  });

  it('is unmeasured when the result is null/missing', () => {
    const result = missedRoundsFromRpcResult(50, null);
    expect(result.measured).toBe(false);
    if (!result.measured) expect(result.reason).toContain('no result');
  });

  it('is unmeasured when the RPC reports an XDPoS-level Error field', () => {
    const result = missedRoundsFromRpcResult(50, { Error: 'epoch not ready' } as any);
    expect(result.measured).toBe(false);
    if (!result.measured) expect(result.reason).toContain('epoch not ready');
  });

  it('is unmeasured when EpochRound/EpochBlockNumber are non-numeric', () => {
    const result = missedRoundsFromRpcResult(50, { EpochRound: 'x', EpochBlockNumber: 'y', MissedRounds: [] } as any);
    expect(result.measured).toBe(false);
    if (!result.measured) expect(result.reason).toContain('non-numeric');
  });
});

describe('networkConsensusConfigFromRpcResult / resolveEpochLength (#941, closes part of #924)', () => {
  it('measures mainnet\'s real epoch/period from the issue\'s own probe', () => {
    const result = networkConsensusConfigFromRpcResult(50, {
      NetworkId: 50,
      ConsensusConfigs: { period: 2, epoch: 900 },
    });
    expect(result.measured).toBe(true);
    if (result.measured) {
      expect(result.value.epochLength).toBe(900);
      expect(result.value.period).toBe(2);
      expect(result.value.networkId).toBe(50);
    }
  });

  it('is unmeasured when ConsensusConfigs is missing — malformed, not a fallback to the registry constant', () => {
    const result = networkConsensusConfigFromRpcResult(50, { NetworkId: 50 } as any);
    expect(result.measured).toBe(false);
    if (!result.measured) {
      expect(result.reason).toContain('ConsensusConfigs');
      expect(result.reason.toLowerCase()).not.toContain('not available');
      expect(result.reason.toLowerCase()).not.toContain('no data');
    }
  });

  it('is unmeasured when epoch/period are non-numeric or non-positive', () => {
    expect(networkConsensusConfigFromRpcResult(50, { ConsensusConfigs: { period: 2, epoch: 0 } } as any).measured).toBe(
      false
    );
    expect(
      networkConsensusConfigFromRpcResult(50, { ConsensusConfigs: { period: -1, epoch: 900 } } as any).measured
    ).toBe(false);
    expect(
      networkConsensusConfigFromRpcResult(50, { ConsensusConfigs: { period: 2, epoch: 'x' } } as any).measured
    ).toBe(false);
  });

  it('is unmeasured on a null result or an XDPoS Error field', () => {
    expect(networkConsensusConfigFromRpcResult(50, null).measured).toBe(false);
    const errResult = networkConsensusConfigFromRpcResult(50, { Error: 'not ready' } as any);
    expect(errResult.measured).toBe(false);
    if (!errResult.measured) expect(errResult.reason).toContain('not ready');
  });

  describe('crossCheckEpochLength — surfaces disagreement rather than picking one', () => {
    it('agrees when measured matches the registry', () => {
      const cc = crossCheckEpochLength({ chainId: 50, measuredEpochLength: 900, registryEpochLength: 900 });
      expect(cc.status).toBe('agree');
    });

    it('surfaces both values on disagreement, never silently preferring one', () => {
      const cc = crossCheckEpochLength({ chainId: 51, measuredEpochLength: 880, registryEpochLength: 900 });
      expect(cc.status).toBe('disagree');
      expect(cc.note).toContain('880');
      expect(cc.note).toContain('900');
    });
  });

  describe('resolveEpochLength — the single place every consumer resolves epochLength through', () => {
    it('resolves to measured_live with the measured value when available', () => {
      const measured = networkConsensusConfigFromRpcResult(51, { ConsensusConfigs: { period: 2, epoch: 880 } });
      const resolved = resolveEpochLength(51, measured);
      expect(resolved.source).toBe('measured_live');
      expect(resolved.epochLength).toBe(880);
      expect(resolved.period).toBe(2);
      expect(resolved.crossCheck?.status).toBe('disagree'); // registry says 900 for chain 51
    });

    it('resolves to the existing registry/assumed constant when nothing is measured, with no crossCheck', () => {
      const resolved = resolveEpochLength(20931, unmeasured<NetworkConsensusConfig>('no RPC'));
      expect(resolved.source).toBe('assumed_default');
      expect(resolved.epochLength).toBe(900);
      expect(resolved.crossCheck).toBeNull();
    });

    it('agrees for chain 50 when the measured value matches the registry 900', () => {
      const measured = networkConsensusConfigFromRpcResult(50, { ConsensusConfigs: { period: 2, epoch: 900 } });
      const resolved = resolveEpochLength(50, measured);
      expect(resolved.source).toBe('measured_live');
      expect(resolved.crossCheck?.status).toBe('agree');
    });
  });
});

describe('v2BlockFromRpcResult (#941) — round, commit status, never guessed', () => {
  it('measures the real v2 block from the issue\'s own probe (round/number diverge, Committed false)', () => {
    const result = v2BlockFromRpcResult(50, {
      Number: 105574202,
      Round: 25501965,
      Committed: false,
      Miner: '0xE4710A854B24062FF37AB6636BD9A456E24C1635',
      ParentHash: '0x5614000000000000000000000000000000000000000000000000000000000000',
    });
    expect(result.measured).toBe(true);
    if (result.measured) {
      expect(result.value.number).toBe(105574202);
      expect(result.value.round).toBe(25501965);
      expect(result.value.number).not.toBe(result.value.round);
      expect(result.value.committed).toBe(false);
      expect(result.value.miner).toBe('0xe4710a854b24062ff37ab6636bd9a456e24c1635');
    }
  });

  it('measures a committed block (Committed: true) faithfully — never assumed', () => {
    const result = v2BlockFromRpcResult(50, { Number: 100, Round: 100, Committed: true });
    expect(result.measured).toBe(true);
    if (result.measured) expect(result.value.committed).toBe(true);
  });

  it('CRITICAL (live-verified 2026-08-01 against both mainnet and Apothem): normalizes Miner\'s real 32-byte left-zero-padded shape down to a standard 20-byte address', () => {
    // Captured live from XDC_RPC_URL: unlike getMasternodesByNumber/
    // getMissedRoundsInEpochByBlockNum's standard 40-hex-char addresses, this
    // RPC's Miner field is 64 hex chars (32-byte, ABI-word-padded). Left
    // un-normalized, this would truncate/display/coinbase-match against the
    // WRONG string.
    const result = v2BlockFromRpcResult(50, {
      Number: 105574978,
      Round: 25502743,
      Committed: false,
      Miner: '0x000000000000000000000000051572edba4a8290bf45dd2d7ab80eb6cd56ccc6',
    });
    expect(result.measured).toBe(true);
    if (result.measured) {
      expect(result.value.miner).toBe('0x051572edba4a8290bf45dd2d7ab80eb6cd56ccc6');
      expect(result.value.miner).toHaveLength(42); // standard 0x + 40 hex chars
    }
  });

  it('is unmeasured when Committed is missing/non-boolean — never assumed committed or uncommitted', () => {
    const missing = v2BlockFromRpcResult(50, { Number: 100, Round: 100 } as any);
    expect(missing.measured).toBe(false);
    if (!missing.measured) expect(missing.reason).toContain('Committed');

    const wrongType = v2BlockFromRpcResult(50, { Number: 100, Round: 100, Committed: 'false' } as any);
    expect(wrongType.measured).toBe(false);
  });

  it('is unmeasured when Number or Round is non-numeric', () => {
    expect(v2BlockFromRpcResult(50, { Number: 'x', Round: 1, Committed: true } as any).measured).toBe(false);
    expect(v2BlockFromRpcResult(50, { Number: 1, Round: 'x', Committed: true } as any).measured).toBe(false);
  });

  it('is unmeasured on a null result or an XDPoS Error field', () => {
    expect(v2BlockFromRpcResult(50, null).measured).toBe(false);
    const errResult = v2BlockFromRpcResult(50, { Error: 'not ready' } as any);
    expect(errResult.measured).toBe(false);
    if (!errResult.measured) expect(errResult.reason).toContain('not ready');
  });

  it('defaults miner/parentHash to null when absent, but still measures', () => {
    const result = v2BlockFromRpcResult(50, { Number: 1, Round: 1, Committed: true });
    expect(result.measured).toBe(true);
    if (result.measured) {
      expect(result.value.miner).toBeNull();
      expect(result.value.parentHash).toBeNull();
    }
  });
});

describe('normalizePaddedAddress (#941) — the live-probe-discovered 32-byte-padded Miner shape', () => {
  it('strips a 24-hex-char zero pad down to the standard 40-hex-char address', () => {
    expect(normalizePaddedAddress('0x000000000000000000000000051572edba4a8290bf45dd2d7ab80eb6cd56ccc6')).toBe(
      '0x051572edba4a8290bf45dd2d7ab80eb6cd56ccc6'
    );
  });

  it('leaves an already-standard 40-hex-char address untouched', () => {
    expect(normalizePaddedAddress('0xe4710a854b24062ff37ab6636bd9a456e24c1635')).toBe(
      '0xe4710a854b24062ff37ab6636bd9a456e24c1635'
    );
  });

  it('leaves an unrecognized shape untouched rather than guessing', () => {
    expect(normalizePaddedAddress('0xnotanaddress')).toBe('0xnotanaddress');
    expect(normalizePaddedAddress('0x1234')).toBe('0x1234');
  });
});

describe('deriveTimeoutRate (#941) — the gap between rounds elapsed and blocks produced', () => {
  it('derives a plausible rate from two samples', () => {
    const prev = { round: 1000, number: 900, measuredAt: '2026-07-31T00:00:00Z' };
    const curr = { round: 1010, number: 905, measuredAt: '2026-07-31T00:01:00Z' };
    const result = deriveTimeoutRate(50, prev, curr);
    expect(result.measured).toBe(true);
    if (result.measured) {
      expect(result.value.roundsElapsed).toBe(10);
      expect(result.value.blocksProduced).toBe(5);
      expect(result.value.timeoutRate).toBeCloseTo(0.5, 10);
    }
  });

  it('is 0 (not unmeasured) when every round produced a block — a real measured zero', () => {
    const prev = { round: 1000, number: 1000, measuredAt: 't0' };
    const curr = { round: 1010, number: 1010, measuredAt: 't1' };
    const result = deriveTimeoutRate(50, prev, curr);
    expect(result.measured).toBe(true);
    if (result.measured) expect(result.value.timeoutRate).toBe(0);
  });

  it('is unmeasured when the round did not advance', () => {
    const prev = { round: 1000, number: 900, measuredAt: 't0' };
    const curr = { round: 1000, number: 900, measuredAt: 't1' };
    const result = deriveTimeoutRate(50, prev, curr);
    expect(result.measured).toBe(false);
    if (!result.measured) expect(result.reason).toContain('did not advance');
  });

  it('is unmeasured when the block number decreased (reorg)', () => {
    const prev = { round: 1000, number: 900, measuredAt: 't0' };
    const curr = { round: 1010, number: 890, measuredAt: 't1' };
    const result = deriveTimeoutRate(50, prev, curr);
    expect(result.measured).toBe(false);
    if (!result.measured) expect(result.reason).toContain('decreased');
  });

  it('is unmeasured when more blocks were produced than rounds elapsed (implausible)', () => {
    const prev = { round: 1000, number: 900, measuredAt: 't0' };
    const curr = { round: 1005, number: 920, measuredAt: 't1' };
    const result = deriveTimeoutRate(50, prev, curr);
    expect(result.measured).toBe(false);
    if (!result.measured) expect(result.reason).toContain('implausible');
  });
});

describe('truncateValidatorAddress (#941) — matches StatsNodeTable coinbase format exactly', () => {
  it('truncates to 6 + … + 4 characters', () => {
    expect(truncateValidatorAddress('0x24c0832d9df8189166d8e4e2cedc40ad69077b17')).toBe('0x24c0…7b17');
  });

  it('leaves short strings untouched', () => {
    expect(truncateValidatorAddress('0xshort')).toBe('0xshort');
  });
});

describe('matchValidatorToCoinbase (#941) — a match is suggestive, never proof', () => {
  it('matches a coinbase present in the counts map (case-insensitively)', () => {
    const counts = { '0x951312719a8a501336ddd0fd2fdf4cd199733157': 3 };
    const result = matchValidatorToCoinbase('0x951312719A8A501336DDD0FD2FDF4CD199733157', counts);
    expect(result.matched).toBe(true);
    expect(result.nodeCount).toBe(3);
  });

  it('does not match when the address is absent from the map', () => {
    const result = matchValidatorToCoinbase('0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef', { '0xother': 1 });
    expect(result.matched).toBe(false);
    expect(result.nodeCount).toBe(0);
  });

  it('does not match against an undefined/null map', () => {
    expect(matchValidatorToCoinbase('0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef', undefined).matched).toBe(false);
    expect(matchValidatorToCoinbase('0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef', null).matched).toBe(false);
  });

  it('COINBASE_MATCH_CAVEAT never claims a match IS proof of validator identity', () => {
    expect(COINBASE_MATCH_CAVEAT.toLowerCase()).toContain('not proof');
    expect(COINBASE_MATCH_CAVEAT.toLowerCase()).toContain('15 nodes');
  });
});

describe('liveQuorumFromRpcResult — penalizedAddresses (#941)', () => {
  it('returns the actual penalized addresses, not only the tally', () => {
    const result = liveQuorumFromRpcResult(50, {
      Number: 105555016,
      Masternodes: new Array(108).fill('0x' + 'aa'.repeat(20)),
      Penalty: ['0x24C0832D9dF8189166D8e4e2cedc40Ad69077B17', '0xa451235cb2284dda8942a16aead3eb494b46d508'],
    });
    expect(result.measured).toBe(true);
    if (result.measured) {
      expect(result.value.penalized).toBe(2);
      expect(result.value.penalizedAddresses).toEqual([
        '0x24c0832d9df8189166d8e4e2cedc40ad69077b17',
        '0xa451235cb2284dda8942a16aead3eb494b46d508',
      ]);
    }
  });

  it('defaults to an empty array when Penalty is absent — never throws, matches the existing count=0 behaviour', () => {
    const result = liveQuorumFromRpcResult(50, {
      Number: 1,
      Masternodes: ['0x' + 'aa'.repeat(20)],
    });
    expect(result.measured).toBe(true);
    if (result.measured) {
      expect(result.value.penalized).toBe(0);
      expect(result.value.penalizedAddresses).toEqual([]);
    }
  });
});
