/**
 * Unit tests for the network benchmarks math (#647).
 *
 * Covers block-interval extraction (outlier cap, zero-gap drop, ordering),
 * realtime/max/theoretical TPS, block-time mean + p95, and finality lag.
 */
import { describe, it, expect } from 'vitest';
import {
  blockIntervals,
  realtimeTps,
  maxObservedTps,
  theoreticalTps,
  computeBenchmarks,
  MIN_TX_GAS,
  MAX_BLOCK_TIME_SEC,
  type BlockSample,
} from '@/lib/benchmarks';

function block(number: number, timestampSec: number, txCount = 0, gasLimit = 0): BlockSample {
  return { number, timestampSec, txCount, gasUsed: txCount * MIN_TX_GAS, gasLimit };
}

describe('blockIntervals', () => {
  it('returns empty for fewer than two blocks', () => {
    expect(blockIntervals([])).toEqual([]);
    expect(blockIntervals([block(1, 100)])).toEqual([]);
  });

  it('computes consecutive gaps regardless of input order', () => {
    const blocks = [block(3, 106), block(1, 100), block(2, 102)];
    expect(blockIntervals(blocks)).toEqual([2, 4]);
  });

  it('drops zero-time gaps (duplicate timestamps / reorg twins)', () => {
    const blocks = [block(1, 100), block(2, 100), block(3, 102)];
    expect(blockIntervals(blocks)).toEqual([2]);
  });

  it('caps outlier gaps at MAX_BLOCK_TIME_SEC', () => {
    const blocks = [block(1, 0), block(2, 600)];
    expect(blockIntervals(blocks)).toEqual([MAX_BLOCK_TIME_SEC]);
  });
});

describe('realtimeTps', () => {
  it('sums interval-owned transactions over the window span', () => {
    // 2s blocks; newer-block txs: 20 + 30 = 50 over 4s → 12.5 tx/s
    const blocks = [block(1, 0, 10), block(2, 2, 20), block(3, 4, 30)];
    expect(realtimeTps(blocks)).toBe(12.5);
  });

  it('returns null when there is no usable interval', () => {
    expect(realtimeTps([])).toBeNull();
    expect(realtimeTps([block(1, 100, 5)])).toBeNull();
    expect(realtimeTps([block(1, 100, 5), block(2, 100, 5)])).toBeNull();
  });

  it('returns 0 for an idle window (all empty blocks)', () => {
    const blocks = [block(1, 0), block(2, 2), block(3, 4)];
    expect(realtimeTps(blocks)).toBe(0);
  });
});

describe('maxObservedTps', () => {
  it('picks the highest single-interval rate', () => {
    const blocks = [block(1, 0, 10), block(2, 2, 20), block(3, 4, 30)];
    // rates: 20/2 = 10, 30/2 = 15
    expect(maxObservedTps(blocks)).toBe(15);
  });

  it('returns null with no usable interval', () => {
    expect(maxObservedTps([block(1, 0, 100)])).toBeNull();
  });
});

describe('theoreticalTps', () => {
  it('is gas limit / min tx gas / mean block time', () => {
    const blocks = [block(1, 0, 0, 42_000_000), block(2, 2, 0, 42_000_000)];
    // 42e6 / 21000 = 2000 txs per block; 2000 / 2s = 1000 tx/s
    expect(theoreticalTps(blocks, 2)).toBe(1000);
  });

  it('returns null when mean block time or gas limit is unknown', () => {
    const blocks = [block(1, 0, 0, 42_000_000)];
    expect(theoreticalTps(blocks, null)).toBeNull();
    expect(theoreticalTps([block(1, 0)], 2)).toBeNull();
  });
});

describe('computeBenchmarks', () => {
  it('returns all-null metrics for an empty sample', () => {
    const result = computeBenchmarks({ blocks: [], bestBlock: null, lastCommittedBlock: null });
    expect(result.sampleSize).toBe(0);
    expect(result.realtimeTps).toBeNull();
    expect(result.maxObservedTps).toBeNull();
    expect(result.theoreticalTps).toBeNull();
    expect(result.blockTimeMeanSec).toBeNull();
    expect(result.blockTimeP95Sec).toBeNull();
    expect(result.finalityLagBlocks).toBeNull();
    expect(result.timeToFinalitySec).toBeNull();
  });

  it('computes the full metric set end-to-end', () => {
    const blocks: BlockSample[] = [];
    for (let i = 0; i <= 20; i++) {
      blocks.push(block(100 + i, i * 2, i % 3 === 0 ? 10 : 0, 42_000_000));
    }
    const result = computeBenchmarks({
      blocks,
      bestBlock: 120,
      lastCommittedBlock: 117,
    });
    expect(result.sampleSize).toBe(21);
    expect(result.blockTimeMeanSec).toBe(2);
    expect(result.blockTimeP95Sec).toBe(2);
    // 6 blocks with 10 txs each (block 0's txs own no interval) = 60 txs over 40s → 1.5 tx/s
    expect(result.realtimeTps).toBe(1.5);
    expect(result.maxObservedTps).toBe(5); // 10 txs / 2s
    expect(result.theoreticalTps).toBe(1000);
    expect(result.finalityLagBlocks).toBe(3);
    expect(result.timeToFinalitySec).toBe(6);
  });

  it('computes p95 with interpolation on a mixed sample', () => {
    const blocks: BlockSample[] = [block(1, 0)];
    for (let i = 1; i <= 19; i++) blocks.push(block(1 + i, i * 2)); // 19 gaps of 2s
    blocks.push(block(21, 19 * 2 + 10)); // one 10s gap
    const result = computeBenchmarks({ blocks, bestBlock: null, lastCommittedBlock: null });
    // 20 sorted gaps: [2×19, 10]; p95 rank = 0.95*19 = 18.05 → 2 + 0.05*(10-2)
    expect(result.blockTimeP95Sec).toBeCloseTo(2.4);
  });

  it('clamps negative finality lag at zero (committed ahead of best)', () => {
    const blocks = [block(1, 0), block(2, 2)];
    const result = computeBenchmarks({ blocks, bestBlock: 100, lastCommittedBlock: 105 });
    expect(result.finalityLagBlocks).toBe(0);
    expect(result.timeToFinalitySec).toBe(0);
  });

  it('reports lag without ttf when block time is unknown', () => {
    const result = computeBenchmarks({ blocks: [], bestBlock: 100, lastCommittedBlock: 97 });
    expect(result.finalityLagBlocks).toBe(3);
    expect(result.timeToFinalitySec).toBeNull();
  });
});
