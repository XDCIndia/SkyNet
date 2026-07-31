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
  type ValidatorSetCounts,
} from '@/lib/xdpos-panel';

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
