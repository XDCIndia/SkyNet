/**
 * Public XDC performance benchmarks (#647).
 *
 * Pure, dependency-free math for the /api/v1/network/benchmarks endpoint so
 * the TPS / block-time / finality logic is unit-testable without a DB or RPC.
 *
 * Inputs are recent blocks from skynet.stats_blocks (the ethstats block feed)
 * plus the fleet's best/committed heights from skynet.nodes. Metrics:
 *   - realtime TPS:     total txs in the sample window ÷ window span
 *   - max observed TPS: max per-interval tx rate (a block's txs ÷ gap to the
 *                       previous block)
 *   - theoretical TPS:  gas limit ÷ min tx gas (21,000) ÷ mean block time —
 *                       the ceiling if every block were packed with
 *                       minimal-cost transfers
 *   - block time:       mean + p95 of consecutive block timestamp gaps
 *   - time-to-finality: (best − last committed) × mean block time (XDPoS 2.0
 *                       finalizes via quorum certificates a few rounds back)
 */

import { percentile } from './gas-oracle';

export const BENCHMARKS_MODEL_VERSION = 'v1-stats-blocks';

/** Minimum gas an EVM transaction can cost — the denominator for theoretical TPS. */
export const MIN_TX_GAS = 21_000;

/** Cap on a single block-time sample (seconds) to swallow outliers, matching
 * the network/stats route convention. */
export const MAX_BLOCK_TIME_SEC = 60;

export interface BlockSample {
  number: number;
  /** Block timestamp, unix seconds. */
  timestampSec: number;
  txCount: number;
  gasUsed: number;
  gasLimit: number;
}

export interface BenchmarksInput {
  blocks: BlockSample[];
  /** Highest block height reported by active fleet nodes, or null. */
  bestBlock: number | null;
  /** Highest committed (finalized) height reported by active fleet nodes, or null. */
  lastCommittedBlock: number | null;
}

export interface NetworkBenchmarks {
  /** Number of distinct blocks the computation is based on. */
  sampleSize: number;
  realtimeTps: number | null;
  maxObservedTps: number | null;
  theoreticalTps: number | null;
  blockTimeMeanSec: number | null;
  blockTimeP95Sec: number | null;
  /** bestBlock − lastCommittedBlock, clamped at 0; null when either side is unknown. */
  finalityLagBlocks: number | null;
  timeToFinalitySec: number | null;
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

/**
 * Consecutive block-time gaps (seconds), ascending by block number. Gaps of
 * 0 (same-timestamp duplicates / reorg twins) are dropped and the remainder
 * capped at MAX_BLOCK_TIME_SEC, mirroring the network/stats route.
 */
export function blockIntervals(blocks: readonly BlockSample[]): number[] {
  const sorted = [...blocks].sort((a, b) => a.number - b.number);
  const intervals: number[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const curr = sorted[i];
    const prev = sorted[i - 1];
    if (!curr || !prev) continue;
    const dt = Math.abs(curr.timestampSec - prev.timestampSec);
    if (dt > 0) intervals.push(Math.min(dt, MAX_BLOCK_TIME_SEC));
  }
  return intervals;
}

/**
 * Realtime TPS over the sample window: each interval "owns" the newer block's
 * transactions, so TPS = Σ txs / Σ interval durations. Returns null when the
 * sample has no usable intervals.
 */
export function realtimeTps(blocks: readonly BlockSample[]): number | null {
  const sorted = [...blocks].sort((a, b) => a.number - b.number);
  let txs = 0;
  let span = 0;
  for (let i = 1; i < sorted.length; i++) {
    const curr = sorted[i];
    const prev = sorted[i - 1];
    if (!curr || !prev) continue;
    const dt = Math.abs(curr.timestampSec - prev.timestampSec);
    if (dt <= 0) continue;
    span += Math.min(dt, MAX_BLOCK_TIME_SEC);
    txs += Math.max(0, curr.txCount);
  }
  if (span <= 0) return null;
  return round2(txs / span);
}

/**
 * Max observed TPS: the highest single-interval tx rate in the sample.
 * Returns null when the sample has no usable intervals.
 */
export function maxObservedTps(blocks: readonly BlockSample[]): number | null {
  const sorted = [...blocks].sort((a, b) => a.number - b.number);
  let max = 0;
  let seen = 0;
  for (let i = 1; i < sorted.length; i++) {
    const curr = sorted[i];
    const prev = sorted[i - 1];
    if (!curr || !prev) continue;
    const dt = Math.abs(curr.timestampSec - prev.timestampSec);
    if (dt <= 0) continue;
    seen++;
    const rate = Math.max(0, curr.txCount) / Math.min(dt, MAX_BLOCK_TIME_SEC);
    if (rate > max) max = rate;
  }
  if (seen === 0) return null;
  return round2(max);
}

/**
 * Theoretical TPS ceiling: max gas limit ÷ minimum tx gas ÷ mean block time.
 * Returns null when the gas limit or mean block time is unknown.
 */
export function theoreticalTps(
  blocks: readonly BlockSample[],
  blockTimeMeanSec: number | null
): number | null {
  if (blockTimeMeanSec == null || blockTimeMeanSec <= 0) return null;
  const gasLimit = Math.max(0, ...blocks.map((b) => b.gasLimit || 0));
  if (gasLimit <= 0) return null;
  return round2(gasLimit / MIN_TX_GAS / blockTimeMeanSec);
}

export function computeBenchmarks(input: BenchmarksInput): NetworkBenchmarks {
  const intervals = blockIntervals(input.blocks);

  const blockTimeMeanSec =
    intervals.length > 0
      ? round2(intervals.reduce((a, b) => a + b, 0) / intervals.length)
      : null;

  const blockTimeP95Sec =
    intervals.length > 0
      ? round2(percentile([...intervals].sort((a, b) => a - b), 0.95))
      : null;

  const finalityLagBlocks =
    input.bestBlock != null && input.lastCommittedBlock != null
      ? Math.max(0, input.bestBlock - input.lastCommittedBlock)
      : null;

  const timeToFinalitySec =
    finalityLagBlocks != null && blockTimeMeanSec != null
      ? round2(finalityLagBlocks * blockTimeMeanSec)
      : null;

  return {
    sampleSize: input.blocks.length,
    realtimeTps: realtimeTps(input.blocks),
    maxObservedTps: maxObservedTps(input.blocks),
    theoreticalTps: theoreticalTps(input.blocks, blockTimeMeanSec),
    blockTimeMeanSec,
    blockTimeP95Sec,
    finalityLagBlocks,
    timeToFinalitySec,
  };
}
