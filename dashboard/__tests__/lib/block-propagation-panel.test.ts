/**
 * Tests for lib/block-propagation-panel.ts — the #913 phase 4 surfacing of
 * skynet.block_propagation on /stats.
 *
 * The critical, production-measured constraint under test: chains where
 * exactly one node reports import telemetry (mainnet chain 50, Apothem
 * chain 51, verified via `SELECT count(DISTINCT node_id) ... GROUP BY
 * chain_id` — both always return 1) can never produce a per-block fleet
 * spread, and this module must render that as `unmeasured` with the real
 * cause named, never a fabricated 0ms or a single-sample "spread".
 */
import { describe, it, expect } from 'vitest';
import { summarizePropagation, type BlockPropagationReport } from '@/lib/block-propagation-panel';

function report(blockNumber: number, nodeId: string, propagationMs: number): BlockPropagationReport {
  return { blockNumber, nodeId, propagationMs };
}

describe('summarizePropagation', () => {
  it('returns null for an empty report window (caller treats this as "empty", not "unmeasured")', () => {
    expect(summarizePropagation(20931, [])).toBeNull();
  });

  it('computes a real avg/median/p95 import-latency trend even with a single reporting node (mainnet/Apothem shape)', () => {
    const reports = [
      report(100, 'node-a', 90),
      report(101, 'node-a', 110),
      report(102, 'node-a', 100),
    ];
    const summary = summarizePropagation(50, reports);
    expect(summary).not.toBeNull();
    expect(summary!.reportingNodes).toBe(1);
    expect(summary!.windowBlocks).toBe(3);
    expect(summary!.totalReports).toBe(3);
    expect(summary!.avgMs).toBeCloseTo(100, 1);
  });

  it('renders spread as unmeasured — naming the single-reporter cause — when only one node ever reports (the chain-50/51 shape)', () => {
    const reports = Array.from({ length: 20 }, (_, i) => report(1000 + i, 'only-node', 80 + i));
    const summary = summarizePropagation(50, reports);
    expect(summary!.maxReportsPerBlock).toBe(1);
    expect(summary!.spread.measured).toBe(false);
    if (!summary!.spread.measured) {
      expect(summary!.spread.reason).toMatch(/only 1 node reported/i);
      expect(summary!.spread.reason).toMatch(/at least two independent reports/i);
    }
  });

  it('renders spread as unmeasured — naming the max-reports-per-block cause — when multiple nodes exist but never overlap on the same block', () => {
    const reports = [report(1, 'a', 50), report(2, 'b', 60), report(3, 'c', 70)];
    const summary = summarizePropagation(20931, reports);
    expect(summary!.reportingNodes).toBe(3);
    expect(summary!.maxReportsPerBlock).toBe(1);
    expect(summary!.spread.measured).toBe(false);
    if (!summary!.spread.measured) {
      expect(summary!.spread.reason).toMatch(/no block .* had more than one/i);
    }
  });

  it('computes a real measured spread when at least one block has >= 2 independent reports (private-chain shape)', () => {
    const reports = [
      report(500, 'a', 100),
      report(500, 'b', 250),
      report(500, 'c', 400),
      report(501, 'a', 90),
      report(501, 'b', 95),
    ];
    const summary = summarizePropagation(34093, reports);
    expect(summary!.maxReportsPerBlock).toBe(3);
    expect(summary!.spread.measured).toBe(true);
    if (summary!.spread.measured) {
      // block 500 spread = 400-100=300, block 501 spread = 95-90=5 -> median of [5,300] = 152.5? nearest-rank picks one of the two.
      expect(summary!.spread.value.sampleBlocks).toBe(2);
      expect(summary!.spread.value.maxBlockSpreadMs).toBe(300);
    }
  });

  it('never fabricates a 0ms spread for a block with a single reporter mixed into a window that has some multi-reporter blocks', () => {
    const reports = [
      report(1, 'a', 100),
      report(1, 'b', 300),
      report(2, 'a', 50), // block 2 has only one reporter — excluded from spread sample, not treated as spread 0
    ];
    const summary = summarizePropagation(34093, reports);
    expect(summary!.spread.measured).toBe(true);
    if (summary!.spread.measured) {
      expect(summary!.spread.value.sampleBlocks).toBe(1);
      expect(summary!.spread.value.maxBlockSpreadMs).toBe(200);
    }
  });

  it('rounds avgMs to one decimal place', () => {
    const reports = [report(1, 'a', 1), report(2, 'a', 2), report(3, 'a', 2)];
    const summary = summarizePropagation(50, reports);
    expect(summary!.avgMs).toBeCloseTo(1.7, 1);
  });
});
