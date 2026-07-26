import { describe, it, expect } from 'vitest';
import {
  computeOrderingMetrics,
  detectCensorship,
  detectOrderingDeviation,
  detectSelfInsertion,
  expectedOrder,
  parseObservedBlock,
  type BlockTx,
  type ObservedBlock,
  type PendingCandidate,
} from '@/lib/censorship-detector';

// Valid-format addresses / hashes used across the fixtures
const MN_A = '0x' + 'aa'.repeat(20);
const MN_B = '0x' + 'bb'.repeat(20);
const SENDER = '0x' + 'cc'.repeat(20);
const HASH_1 = '0x' + '11'.repeat(32);
const HASH_2 = '0x' + '22'.repeat(32);
const HASH_3 = '0x' + '33'.repeat(32);
const HASH_4 = '0x' + '44'.repeat(32);
const PENDING_HASH = '0x' + 'ee'.repeat(32);

function tx(hash: string, gasPriceWei: string | null, from: string | null = SENDER): BlockTx {
  return { hash, from, gasPriceWei };
}

function block(blockNumber: number, proposer: string | null, txs: BlockTx[]): ObservedBlock {
  return { blockNumber, proposer, txs };
}

describe('expectedOrder', () => {
  it('sorts transactions by gas price descending', () => {
    const order = expectedOrder([
      tx(HASH_1, '100'),
      tx(HASH_2, '300'),
      tx(HASH_3, '200'),
    ]);
    expect(order).toEqual([HASH_2, HASH_3, HASH_1]);
  });

  it('is stable on equal gas prices (actual position wins ties)', () => {
    const order = expectedOrder([
      tx(HASH_1, '100'),
      tx(HASH_2, '100'),
      tx(HASH_3, '50'),
    ]);
    expect(order).toEqual([HASH_1, HASH_2, HASH_3]);
  });

  it('treats unknown gas prices as zero-fee', () => {
    const order = expectedOrder([
      tx(HASH_1, null),
      tx(HASH_2, '1'),
    ]);
    expect(order).toEqual([HASH_2, HASH_1]);
  });
});

describe('computeOrderingMetrics', () => {
  it('reports a perfect score for fee-descending order', () => {
    const metrics = computeOrderingMetrics([
      tx(HASH_1, '300'),
      tx(HASH_2, '200'),
      tx(HASH_3, '100'),
    ]);
    expect(metrics).toMatchObject({
      totalTxs: 3,
      inversions: 0,
      displacedTxs: 0,
      maxDisplacement: 0,
      fairnessScore: 1,
    });
  });

  it('counts inversions for a fully inverted block', () => {
    const metrics = computeOrderingMetrics([
      tx(HASH_1, '100'),
      tx(HASH_2, '200'),
      tx(HASH_3, '300'),
    ]);
    expect(metrics.inversions).toBe(3); // all 3 pairs violate fee order
    expect(metrics.fairnessScore).toBe(0);
    expect(metrics.displacedTxs).toBe(2); // ends swapped, middle stays
    expect(metrics.maxDisplacement).toBe(2);
  });

  it('does not count equal-fee pairs as inversions', () => {
    const metrics = computeOrderingMetrics([
      tx(HASH_1, '100'),
      tx(HASH_2, '100'),
      tx(HASH_3, '200'),
    ]);
    expect(metrics.inversions).toBe(2); // HASH_1<HASH_3 and HASH_2<HASH_3
  });

  it('handles empty and single-tx blocks', () => {
    expect(computeOrderingMetrics([])).toMatchObject({ inversions: 0, fairnessScore: 1 });
    expect(computeOrderingMetrics([tx(HASH_1, '1')])).toMatchObject({
      inversions: 0,
      fairnessScore: 1,
    });
  });
});

describe('detectOrderingDeviation', () => {
  it('flags a block once inversions reach the threshold', () => {
    const event = detectOrderingDeviation(
      block(100, MN_A, [
        tx(HASH_1, '100'),
        tx(HASH_2, '200'),
        tx(HASH_3, '300'),
      ]),
      3,
    );

    expect(event).not.toBeNull();
    expect(event).toMatchObject({
      masternode: MN_A,
      xdcAddress: 'xdc' + MN_A.slice(2),
      blockNumber: 100,
      eventType: 'ordering_deviation',
      txHash: null,
      severity: 'warning',
    });
    expect(event!.details).toMatchObject({ inversions: 3, totalTxs: 3, minInversions: 3 });
  });

  it('stays silent below the inversion threshold', () => {
    const event = detectOrderingDeviation(
      block(100, MN_A, [tx(HASH_1, '100'), tx(HASH_2, '200')]),
      3,
    );
    expect(event).toBeNull();
  });

  it('ignores proposer-less blocks', () => {
    const event = detectOrderingDeviation(
      block(100, null, [tx(HASH_1, '100'), tx(HASH_2, '200'), tx(HASH_3, '300')]),
      3,
    );
    expect(event).toBeNull();
  });
});

describe('detectSelfInsertion', () => {
  it('flags a proposer tx placed ahead of higher-fee transactions', () => {
    const events = detectSelfInsertion(
      block(100, MN_A, [
        tx(HASH_1, '10', MN_A), // proposer's own low-fee tx first
        tx(HASH_2, '500'),
        tx(HASH_3, '300'),
      ]),
    );

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      masternode: MN_A,
      blockNumber: 100,
      eventType: 'self_insertion',
      txHash: HASH_1,
      severity: 'warning',
    });
    expect(events[0]!.details).toMatchObject({ position: 0, outrankedBy: 2, gasPriceWei: '10' });
  });

  it('treats a proposer tx with unknown gas price as zero-fee', () => {
    const events = detectSelfInsertion(
      block(100, MN_A, [tx(HASH_1, null, MN_A), tx(HASH_2, '500')]),
    );
    expect(events).toHaveLength(1);
    expect(events[0]!.details).toMatchObject({ gasPriceWei: '0' });
  });

  it('ignores a proposer tx that is not outranking higher-fee txs', () => {
    const events = detectSelfInsertion(
      block(100, MN_A, [
        tx(HASH_1, '500'),
        tx(HASH_2, '10', MN_A), // proposer's own tx last, lower fee — fair
      ]),
    );
    expect(events).toHaveLength(0);
  });

  it('ignores transactions from other senders', () => {
    const events = detectSelfInsertion(
      block(100, MN_A, [tx(HASH_1, '10', MN_B), tx(HASH_2, '500')]),
    );
    expect(events).toHaveLength(0);
  });

  it('ignores proposer-less blocks', () => {
    const events = detectSelfInsertion(
      block(100, null, [tx(HASH_1, '10', MN_A), tx(HASH_2, '500')]),
    );
    expect(events).toHaveLength(0);
  });
});

describe('detectCensorship', () => {
  const candidate: PendingCandidate = {
    hash: PENDING_HASH,
    from: SENDER,
    gasPriceWei: '1000',
  };
  const lowerFeeBlock = (n: number, proposer: string | null) =>
    block(n, proposer, [tx(HASH_1, '100'), tx(HASH_2, '500')]); // both < 1000

  it('flags a proposer skipping a pending tx across the threshold of consecutive blocks', () => {
    const events = detectCensorship(
      [lowerFeeBlock(100, MN_A), lowerFeeBlock(101, MN_A), lowerFeeBlock(102, MN_A)],
      [candidate],
      3,
    );

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      masternode: MN_A,
      xdcAddress: 'xdc' + MN_A.slice(2),
      blockNumber: 102, // most recent skipped height
      eventType: 'censorship',
      txHash: PENDING_HASH,
      severity: 'critical',
    });
    expect(events[0]!.details).toMatchObject({
      skippedBlocks: 3,
      skipThreshold: 3,
      gasPriceWei: '1000',
      candidateFrom: SENDER,
    });
  });

  it('stays silent below the skip threshold', () => {
    const events = detectCensorship(
      [lowerFeeBlock(100, MN_A), lowerFeeBlock(101, MN_A)],
      [candidate],
      3,
    );
    expect(events).toHaveLength(0);
  });

  it('accumulates skips across interleaved proposers independently', () => {
    const events = detectCensorship(
      [
        lowerFeeBlock(100, MN_A),
        lowerFeeBlock(101, MN_B),
        lowerFeeBlock(102, MN_A),
        lowerFeeBlock(103, MN_B),
        lowerFeeBlock(104, MN_A),
      ],
      [candidate],
      3,
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ masternode: MN_A, blockNumber: 104 });
    expect(events[0]!.details).toMatchObject({ skippedBlocks: 3 });
  });

  it('does not count blocks that only include same-or-higher-fee txs', () => {
    const richBlock = (n: number) => block(n, MN_A, [tx(HASH_1, '2000')]); // all >= candidate
    const events = detectCensorship(
      [richBlock(100), richBlock(101), richBlock(102)],
      [candidate],
      3,
    );
    expect(events).toHaveLength(0);
  });

  it('does not count empty blocks (no evidence of preference)', () => {
    const events = detectCensorship(
      [block(100, MN_A, []), block(101, MN_A, []), block(102, MN_A, [])],
      [candidate],
      3,
    );
    expect(events).toHaveLength(0);
  });

  it('ignores candidates that were mined within the window', () => {
    const events = detectCensorship(
      [
        lowerFeeBlock(100, MN_A),
        lowerFeeBlock(101, MN_A),
        block(102, MN_A, [tx(PENDING_HASH, '1000')]),
      ],
      [candidate],
      2,
    );
    expect(events).toHaveLength(0);
  });

  it('breaks the trailing run when the most recent block is not an eligible skip', () => {
    const events = detectCensorship(
      [
        lowerFeeBlock(100, MN_A),
        lowerFeeBlock(101, MN_A),
        lowerFeeBlock(102, MN_A),
        block(103, MN_A, []), // tip is empty — run stops here
      ],
      [candidate],
      3,
    );
    expect(events).toHaveLength(0);
  });

  it('skips candidates without a usable gas price or hash', () => {
    const events = detectCensorship(
      [lowerFeeBlock(100, MN_A), lowerFeeBlock(101, MN_A), lowerFeeBlock(102, MN_A)],
      [
        { hash: PENDING_HASH, from: SENDER, gasPriceWei: null },
        { hash: 'not-a-hash', from: SENDER, gasPriceWei: '1000' },
      ],
      3,
    );
    expect(events).toHaveLength(0);
  });

  it('handles empty inputs', () => {
    expect(detectCensorship([], [candidate], 3)).toHaveLength(0);
    expect(detectCensorship([lowerFeeBlock(100, MN_A)], [], 3)).toHaveLength(0);
  });
});

describe('parseObservedBlock', () => {
  it('parses a full eth_getBlockByNumber result', () => {
    const parsed = parseObservedBlock({
      number: '0x64',
      hash: HASH_4.toUpperCase().replace('0X', '0x'),
      miner: MN_A.toUpperCase().replace('0X', '0x'),
      transactions: [
        { hash: HASH_1, from: SENDER, gasPrice: '0x3e8' },
        { hash: HASH_2, from: SENDER, gasPrice: '100' },
      ],
    });

    expect(parsed).toEqual({
      blockNumber: 100,
      proposer: MN_A,
      txs: [
        { hash: HASH_1, from: SENDER, gasPriceWei: '1000' },
        { hash: HASH_2, from: SENDER, gasPriceWei: '100' },
      ],
    });
  });

  it('returns null for pending blocks and malformed payloads', () => {
    expect(parseObservedBlock(null)).toBeNull();
    expect(parseObservedBlock({})).toBeNull();
    expect(parseObservedBlock({ number: '0x64' })).toBeNull(); // no hash => pending
    expect(parseObservedBlock({ number: '0x64', hash: HASH_1 })).toMatchObject({
      blockNumber: 100,
      txs: [],
    });
  });

  it('skips malformed transactions but keeps the block', () => {
    const parsed = parseObservedBlock({
      number: '0x64',
      hash: HASH_4,
      miner: MN_A,
      transactions: [{ hash: 'garbage' }, null, { hash: HASH_1, gasPrice: '0x1' }],
    });
    expect(parsed!.txs).toEqual([{ hash: HASH_1, from: null, gasPriceWei: '1' }]);
  });
});
