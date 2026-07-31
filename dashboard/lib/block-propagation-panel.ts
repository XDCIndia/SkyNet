/**
 * Block propagation panel — pure helpers (#913 phase 4).
 *
 * skynet.block_propagation (migration 136, #750) records per-node
 * seal-to-import latency and is live with 5M+ rows, but nothing on /stats
 * reads it (the existing PropagationHeatmap component on /network and
 * /peers/census does, but /stats has no view onto this table at all).
 *
 * Verified against production before building this (read-only SELECTs, see
 * PR description): reports per block range ~5-14 on private chains but are
 * EXACTLY 1 on chains 50 (mainnet) and 51 (Apothem) — those two chains have
 * exactly one fleet node wired into the ethstats ingest path that writes
 * this table (`SELECT count(DISTINCT node_id) ... GROUP BY chain_id` = 1 for
 * both, every day checked). That makes any "how widely did this block
 * propagate across the fleet" figure — a cross-node spread for one
 * specific block — structurally unmeasurable on those two chains: a spread
 * needs at least two independent observers of the same block, and none
 * exist there. This module computes that fact from the data itself
 * (max reports-per-block in the sampled window) rather than hardcoding
 * "chains 50/51 are special" — so it stays correct if a chain's reporting
 * node count ever changes.
 *
 * Two distinct honest metrics, not one conflated "propagation" number:
 *   1. Import-latency trend (avgMs/medianMs/p95Ms) — a real measured value
 *      on every chain with at least one report, even chains with only one
 *      reporting node. This is a time series of one node's own seal→import
 *      delay, not a claim about the fleet.
 *   2. Per-block fleet spread — how much reported import time varies
 *      *for the same block* across independently-reporting nodes. Requires
 *      >= 2 reports for at least one block in the window; `unmeasured`
 *      with the real cause otherwise (never a fabricated 0ms, never a
 *      single-sample "spread").
 *
 * No jsdom in this project (vitest runs in 'node') — this is a pure,
 * directly-testable function per the stats-row.ts / xdpos-panel.ts /
 * stats-underperformance.ts precedent; the API route
 * (app/api/v1/stats/block-propagation/route.ts) only does the DB read.
 */

import { measuredValue, unmeasured, type Measured } from './measured-contract';

export interface BlockPropagationReport {
  blockNumber: number;
  nodeId: string;
  propagationMs: number;
}

export interface PropagationSpreadStats {
  /** Median of (max - min) propagation_ms across nodes, per block, over
   *  every block in the window with >= 2 independent reports. */
  medianBlockSpreadMs: number;
  maxBlockSpreadMs: number;
  /** How many blocks in the window had >= 2 reports — the sample this is computed over. */
  sampleBlocks: number;
}

export interface PropagationPanelSummary {
  chainId: number;
  /** Distinct blocks observed in the sampled window. */
  windowBlocks: number;
  /** Distinct nodes that reported in the sampled window. */
  reportingNodes: number;
  totalReports: number;
  /** Highest report count seen for any single block in the window. */
  maxReportsPerBlock: number;
  avgMs: number;
  medianMs: number;
  p95Ms: number;
  spread: Measured<PropagationSpreadStats>;
}

/** Nearest-rank percentile over an already-sorted ascending array. */
function percentileOfSorted(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/**
 * Summarize a window of raw block_propagation reports into the panel's
 * honest metrics. Returns `null` when there is nothing in the window at all
 * — the caller treats that as an 'empty' DataState (the table was read
 * successfully and this chain simply has no reports in range), distinct
 * from the per-metric `unmeasured` states inside a non-null summary.
 */
export function summarizePropagation(
  chainId: number,
  reports: readonly BlockPropagationReport[]
): PropagationPanelSummary | null {
  if (reports.length === 0) return null;

  const byBlock = new Map<number, number[]>();
  const nodeIds = new Set<string>();
  const allMs: number[] = [];

  for (const r of reports) {
    nodeIds.add(r.nodeId);
    allMs.push(r.propagationMs);
    const existing = byBlock.get(r.blockNumber);
    if (existing) existing.push(r.propagationMs);
    else byBlock.set(r.blockNumber, [r.propagationMs]);
  }

  const sortedAll = [...allMs].sort((a, b) => a - b);
  const avgMs = allMs.reduce((sum, v) => sum + v, 0) / allMs.length;

  let maxReportsPerBlock = 0;
  const blockSpreads: number[] = [];
  for (const values of byBlock.values()) {
    maxReportsPerBlock = Math.max(maxReportsPerBlock, values.length);
    if (values.length >= 2) {
      blockSpreads.push(Math.max(...values) - Math.min(...values));
    }
  }

  const spread: Measured<PropagationSpreadStats> =
    blockSpreads.length === 0
      ? unmeasured<PropagationSpreadStats>(
          nodeIds.size <= 1
            ? `Only ${nodeIds.size} node reported block-import telemetry for this chain in the sampled window — a propagation spread needs at least two independent reports of the same block, and this chain never has more than one.`
            : `No block in the sampled window had more than one independent report (max ${maxReportsPerBlock} report(s) per block seen, across ${nodeIds.size} reporting nodes) — a propagation spread needs at least two reports of the same block to compare.`
        )
      : measuredValue({
          medianBlockSpreadMs: percentileOfSorted([...blockSpreads].sort((a, b) => a - b), 50),
          maxBlockSpreadMs: Math.max(...blockSpreads),
          sampleBlocks: blockSpreads.length,
        });

  return {
    chainId,
    windowBlocks: byBlock.size,
    reportingNodes: nodeIds.size,
    totalReports: reports.length,
    maxReportsPerBlock,
    avgMs: round1(avgMs),
    medianMs: percentileOfSorted(sortedAll, 50),
    p95Ms: percentileOfSorted(sortedAll, 95),
    spread,
  };
}
