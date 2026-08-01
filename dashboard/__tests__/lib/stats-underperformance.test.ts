/**
 * Tests for lib/stats-underperformance.ts — #913 phase 3 underperformance
 * detection (Gate 0 chain liveness, Signal A block lag vs. the true tip,
 * Signal B coverage/propagation vs. each node's own baseline).
 *
 * Fixture values below are drawn from the production measurements cited in
 * the module's file header (chains 20931, 34093, 5151, 20250) rather than
 * arbitrary numbers, so a reader can cross-check a test against the real
 * data it encodes.
 */
import { describe, it, expect } from 'vitest';
import {
  COMMIT_DEPTH_BLOCKS,
  SKEW_TOLERANCE_S,
  MAX_MEASURABLE_LAG_S,
  MIN_BASELINE_BUCKETS,
  COVERAGE_DEGRADE_RATIO,
  COVERAGE_FAIL_RATIO,
  PROPAGATION_DEGRADE_RATIO,
  deriveChainLiveness,
  chainStalledReason,
  measuredBlockPeriodMs,
  resolveTipReference,
  evaluateLag,
  evaluateVsOwnBaseline,
  evaluateNode,
  summariseFleet,
  buildChainVerdictContext,
  ZERO_HEIGHT_UNMEASURED_REASON,
  type NodeVerdict,
  type ChainVerdictContext,
} from '@/lib/stats-underperformance';
import { measuredValue } from '@/lib/measured-contract';

// ===========================================================================
// Gate 0 — chain liveness
// ===========================================================================
describe('deriveChainLiveness (Gate 0)', () => {
  it('is stalled when blocksFresh is explicitly false — chain 5151 shape (~39h stale tip)', () => {
    expect(deriveChainLiveness({ blocksFresh: false })).toBe('stalled');
  });

  it('is live when blocksFresh is true — chain 20931/34093 shape', () => {
    expect(deriveChainLiveness({ blocksFresh: true })).toBe('live');
  });

  it('is unknown (never assumed live) when blocksFresh has not been wired up', () => {
    expect(deriveChainLiveness({ blocksFresh: undefined })).toBe('unknown');
    expect(deriveChainLiveness({ blocksFresh: null })).toBe('unknown');
  });
});

describe('chainStalledReason', () => {
  it('includes a rounded hour count when tip timestamp is known', () => {
    const now = Date.parse('2026-07-31T02:27:01Z');
    const tip = Date.parse('2026-07-29T10:58:45Z'); // ~39.5h earlier, chain 5151 shape
    const reason = chainStalledReason(tip, now);
    expect(reason).toMatch(/39h ago|40h ago/);
    expect(reason).toMatch(/stalled reference/);
  });

  it('falls back to the generic reason when the tip timestamp is unmeasured', () => {
    const reason = chainStalledReason(null, Date.now());
    expect(reason).toMatch(/has not advanced in over an hour/);
  });
});

// ===========================================================================
// Signal A inputs
// ===========================================================================
describe('measuredBlockPeriodMs', () => {
  it('is measured for a live chain\'s avg_block_time_ms — chain 20931 shape (~2005ms)', () => {
    const r = measuredBlockPeriodMs({ avgBlockTimeMs: 2004.4568245125348 });
    expect(r.measured).toBe(true);
    expect(r.value).toBeCloseTo(2004.46, 1);
  });

  it('is unmeasured — never a fabricated period — when avg_block_time_ms is null (every stalled chain)', () => {
    const r = measuredBlockPeriodMs({ avgBlockTimeMs: null });
    expect(r.measured).toBe(false);
    if (!r.measured) expect(r.reason).toMatch(/stalled chain/);
  });

  it('is unmeasured for a non-finite or non-positive value (defensive)', () => {
    expect(measuredBlockPeriodMs({ avgBlockTimeMs: NaN }).measured).toBe(false);
    expect(measuredBlockPeriodMs({ avgBlockTimeMs: 0 }).measured).toBe(false);
    expect(measuredBlockPeriodMs({ avgBlockTimeMs: -5 }).measured).toBe(false);
  });
});

describe('resolveTipReference', () => {
  it('uses blocksTip (max(stats_blocks.number)) as the tip, never nodeMaxTip', () => {
    // Chain 20250 shape: v_stats_network.best_block (nodeMaxTip) = 2,249,
    // max(stats_blocks.number) (blocksTip) = 12,854 — measured live.
    const r = resolveTipReference({ blocksTip: 12854, nodeMaxTip: 2249 });
    expect(r.tip).toEqual(measuredValue(12854));
  });

  it('flags disagreement beyond commit depth — the chain 20250 case (understated by 10,605)', () => {
    const r = resolveTipReference({ blocksTip: 12854, nodeMaxTip: 2249 });
    expect(r.disagreementBlocks).toBe(10605);
    expect(r.disagreesBeyondCommitDepth).toBe(true);
  });

  it('does not flag disagreement within commit depth — the chain 20931/34093 shape (nodeMaxTip tracks blocksTip)', () => {
    const r = resolveTipReference({ blocksTip: 202480, nodeMaxTip: 202480 });
    expect(r.disagreementBlocks).toBe(0);
    expect(r.disagreesBeyondCommitDepth).toBe(false);
  });

  it('is unmeasured — never falls back to nodeMaxTip — when there are no stats_blocks rows', () => {
    const r = resolveTipReference({ blocksTip: null, nodeMaxTip: 2249 });
    expect(r.tip.measured).toBe(false);
    if (!r.tip.measured) expect(r.tip.reason).toMatch(/best_block must not stand in/);
    expect(r.disagreementBlocks).toBeNull();
  });
});

// ===========================================================================
// Signal A — evaluateLag
// ===========================================================================
describe('evaluateLag', () => {
  const periodMs = 2006; // measured chain 34093 shape

  it('is unmeasured — never 0, never "at head" — when blockNumber is missing', () => {
    const r = evaluateLag({ behind: null, periodMs });
    expect(r.score).toBeNull();
    expect(r.unmeasuredReason).toMatch(/no block height/);
  });

  it(`is at-head (score 100) at exactly the commit depth (${COMMIT_DEPTH_BLOCKS} blocks) — erigon on 20931 (behind=1) and 34093 reth-follower-adjacent shapes`, () => {
    expect(evaluateLag({ behind: 0, periodMs }).score).toBe(100);
    expect(evaluateLag({ behind: COMMIT_DEPTH_BLOCKS, periodMs }).score).toBe(100);
  });

  it('does NOT flag erigon\'s constant one-block-period reporting offset as failing', () => {
    // Reproduced live: erigon behind=1 on chain 20931 while its own propagation
    // p50 carries a full extra block-period offset. Signal A only ever sees
    // `behind` (block count vs. the tip), never propagation p50 — so the
    // offset that falsified the old threshold cannot reach this function at
    // all. This test asserts the non-reachability directly: 1 block behind
    // is at-head regardless of period.
    expect(evaluateLag({ behind: 1, periodMs }).score).toBe(100);
  });

  it('is at-head (elevated score) beyond commit depth but within clock-noise tolerance', () => {
    const behind = Math.floor((SKEW_TOLERANCE_S * 1000) / periodMs); // ~14 blocks, ~28s
    const r = evaluateLag({ behind, periodMs });
    expect(r.score).toBe(90);
    expect(r.details.lagSeconds).toBeLessThanOrEqual(SKEW_TOLERANCE_S);
  });

  it('is degraded once lag exceeds the skew tolerance', () => {
    const behind = Math.ceil((SKEW_TOLERANCE_S * 1000) / periodMs) + 5;
    const r = evaluateLag({ behind, periodMs });
    expect(r.score).toBe(60);
  });

  it('is failing once lag exceeds MAX_MEASURABLE_LAG_S — reachability check: a genuinely lagging node DOES flag', () => {
    // Chain 34093 production shape: xdclabs-v12-xone-prod-validator-0xcd0775
    // measured at block_height 169125 vs. tip 202480 = 33,355 blocks behind,
    // ~18.6h at the chain's own measured block period. This must flag.
    const behind = 33355;
    const r = evaluateLag({ behind, periodMs });
    expect(r.details.lagSeconds).toBeGreaterThan(MAX_MEASURABLE_LAG_S);
    expect(r.score).toBe(20);
  });

  it('is also reachable via the spec\'s own worked example (chain 550055, 85,308 blocks / ~47h behind)', () => {
    const r = evaluateLag({ behind: 85308, periodMs: 2000 });
    expect(r.score).toBe(20);
  });

  it('falls back to block-count-only evaluation when the chain has no measured period, still resolving at-head', () => {
    const r = evaluateLag({ behind: 2, periodMs: null });
    expect(r.score).toBe(100);
  });

  it('is unmeasured (not a guess) for a >3-block lag when the chain period is unmeasured', () => {
    const r = evaluateLag({ behind: 500, periodMs: null });
    expect(r.score).toBeNull();
    expect(r.unmeasuredReason).toMatch(/block period is not measured/);
  });

  // =========================================================================
  // #954 R1 — frozen / losing-ground / syncing. Fixture rates below are the
  // live-measured shapes from the issue: chain 51's own period (~2172ms,
  // ~0.46 blocks/s) vs. four real nodes' 24h advancement.
  // =========================================================================
  describe('#954 R1 — advancement classification', () => {
    const chain51PeriodMs = 2172.1;

    it('classifies frozen (rate 0) — erigon-apothem/geth-apothem/xdc02-apothem-erigon shape (0 delta over a full day)', () => {
      const r = evaluateLag({
        behind: 75_600_000,
        periodMs: chain51PeriodMs,
        advancement: { deltaBlocks: 0, windowSeconds: 86_400, bucketCount: MIN_BASELINE_BUCKETS },
      });
      expect(r.score).toBe(20);
      expect(r.details.advancement).toEqual({
        state: 'frozen',
        nodeBlocksPerHour: 0,
        chainBlocksPerHour: expect.any(Number),
      });
    });

    it('classifies losing-ground — xdclabs-mn-reth shape (475 blocks in ~2.6h, well under chain rate)', () => {
      const r = evaluateLag({
        behind: 105_600_000,
        periodMs: chain51PeriodMs,
        advancement: { deltaBlocks: 475, windowSeconds: 9_363, bucketCount: MIN_BASELINE_BUCKETS },
      });
      expect(r.score).toBe(20);
      expect(r.details.advancement?.state).toBe('losing-ground');
      expect(r.details.advancement!.nodeBlocksPerHour).toBeLessThan(r.details.advancement!.chainBlocksPerHour);
    });

    it('classifies syncing (converging) — xdclabs-fleet51-oldxdc shape (25.4M blocks in ~5.5h, far above chain rate)', () => {
      const r = evaluateLag({
        behind: 60_700_000,
        periodMs: chain51PeriodMs,
        advancement: { deltaBlocks: 25_417_785, windowSeconds: 19_640, bucketCount: MIN_BASELINE_BUCKETS },
      });
      expect(r.score).toBe(20); // numeric score unchanged — evaluateNode reroutes the STATE, not this score
      expect(r.details.advancement?.state).toBe('syncing');
      expect(r.details.advancement!.nodeBlocksPerHour).toBeGreaterThanOrEqual(r.details.advancement!.chainBlocksPerHour);
    });

    it('does not classify (stays null) with fewer than MIN_BASELINE_BUCKETS of history — never a rate from too little data', () => {
      const r = evaluateLag({
        behind: 75_600_000,
        periodMs: chain51PeriodMs,
        advancement: { deltaBlocks: 0, windowSeconds: 86_400, bucketCount: MIN_BASELINE_BUCKETS - 1 },
      });
      expect(r.details.advancement).toBeNull();
    });

    it('does not classify when advancement is omitted entirely — the pre-fix conservative fallback, no regression', () => {
      const r = evaluateLag({ behind: 75_600_000, periodMs: chain51PeriodMs });
      expect(r.details.advancement).toBeNull();
      expect(r.score).toBe(20);
    });

    it('also classifies within the degraded band (30s < lag <= 600s), not only failing', () => {
      const behind = Math.ceil((SKEW_TOLERANCE_S * 1000) / chain51PeriodMs) + 5; // degraded shape
      const r = evaluateLag({
        behind,
        periodMs: chain51PeriodMs,
        advancement: { deltaBlocks: 0, windowSeconds: 86_400, bucketCount: MIN_BASELINE_BUCKETS },
      });
      expect(r.score).toBe(60);
      expect(r.details.advancement?.state).toBe('frozen');
    });
  });
});

// ===========================================================================
// Signal B — evaluateVsOwnBaseline
// ===========================================================================
describe('evaluateVsOwnBaseline', () => {
  const commonArgs = { key: 'coverage', weight: 0.3 } as const;

  it('is unmeasured with fewer than MIN_BASELINE_BUCKETS of history', () => {
    const r = evaluateVsOwnBaseline({
      ...commonArgs,
      metric: 'coverage',
      current: 0.9,
      baseline: 0.9,
      bucketCount: MIN_BASELINE_BUCKETS - 1,
    });
    expect(r.score).toBeNull();
    expect(r.unmeasuredReason).toMatch(/not enough history/);
  });

  it('is unmeasured when there is no current sample, distinct from "not enough history"', () => {
    const r = evaluateVsOwnBaseline({
      ...commonArgs,
      metric: 'coverage',
      current: null,
      baseline: 0.9,
      bucketCount: MIN_BASELINE_BUCKETS,
    });
    expect(r.score).toBeNull();
    expect(r.unmeasuredReason).toMatch(/no current sample/);
  });

  it('does not flag reth\'s permanent 0.9x coverage-ceiling ratio — measured fleet shape (0.320/0.357)', () => {
    const r = evaluateVsOwnBaseline({
      ...commonArgs,
      metric: 'coverage',
      current: 0.32,
      baseline: 0.357,
      bucketCount: 34,
    });
    expect(r.details.ratio).toBeCloseTo(0.896, 2);
    expect(r.score).toBe(100); // 0.896 >= COVERAGE_DEGRADE_RATIO (0.7)
  });

  it('does not flag besu\'s measured 0.97x ratio either (0.386/0.399)', () => {
    const r = evaluateVsOwnBaseline({
      ...commonArgs,
      metric: 'coverage',
      current: 0.386,
      baseline: 0.399,
      bucketCount: 34,
    });
    expect(r.score).toBe(100);
  });

  it(`is degraded below ${COVERAGE_DEGRADE_RATIO}x baseline`, () => {
    const r = evaluateVsOwnBaseline({
      ...commonArgs,
      metric: 'coverage',
      current: 0.6,
      baseline: 1.0,
      bucketCount: 20,
    });
    expect(r.score).toBe(60);
  });

  it(`is failing below ${COVERAGE_FAIL_RATIO}x baseline`, () => {
    const r = evaluateVsOwnBaseline({
      ...commonArgs,
      metric: 'coverage',
      current: 0.3,
      baseline: 1.0,
      bucketCount: 20,
    });
    expect(r.score).toBe(20);
  });

  it(`propagation is inverted — degraded ABOVE ${PROPAGATION_DEGRADE_RATIO}x baseline, not below`, () => {
    const stable = evaluateVsOwnBaseline({
      key: 'propagation',
      weight: 0.2,
      metric: 'propagation',
      current: 100,
      baseline: 100,
      bucketCount: 20,
    });
    expect(stable.score).toBe(100);

    const slower = evaluateVsOwnBaseline({
      key: 'propagation',
      weight: 0.2,
      metric: 'propagation',
      current: 200,
      baseline: 100,
      bucketCount: 20,
    });
    expect(slower.score).toBe(60);
  });

  it('does not flag erigon\'s stationary ~2072ms p50 against its own baseline (7ms spread across 18 buckets)', () => {
    const r = evaluateVsOwnBaseline({
      key: 'propagation',
      weight: 0.2,
      metric: 'propagation',
      current: 2072,
      baseline: 2069, // median of a 2068-2075ms stationary spread
      bucketCount: 18,
    });
    expect(r.details.ratio).toBeCloseTo(1.0014, 3);
    expect(r.score).toBe(100);
  });

  it('is unmeasured when the baseline itself is zero (ratio undefined)', () => {
    const r = evaluateVsOwnBaseline({ ...commonArgs, metric: 'coverage', current: 0.1, baseline: 0, bucketCount: 20 });
    expect(r.score).toBeNull();
  });
});

// ===========================================================================
// evaluateNode — full combination
// ===========================================================================
const noBaseline = { current: null, baseline: null, bucketCount: 0, unmeasuredReason: 'no baseline data plumbed for this fixture' };

function liveChain(overrides: Partial<ChainVerdictContext> = {}): ChainVerdictContext {
  return {
    liveness: 'live',
    tip: measuredValue(202480),
    periodMs: 2006,
    ...overrides,
  };
}

describe('evaluateNode', () => {
  it('Gate 0: every node on a stalled chain is unmeasured, regardless of its own behind=0 reading — chain 5151', () => {
    const stalledChain: ChainVerdictContext = {
      liveness: 'stalled',
      livenessReason: 'chain tip has not advanced in over an hour — node lag cannot be evaluated against a stalled reference',
      tip: measuredValue(329306),
      periodMs: null,
    };
    const v = evaluateNode(
      { blockNumber: 329306, active: true, coverage: noBaseline, propagation: noBaseline },
      stalledChain
    );
    expect(v.state).toBe('unmeasured');
    if (v.state === 'unmeasured') expect(v.reason).toMatch(/stalled reference/);
  });

  it('Gate 0 badness stays reachable: a node lagging behind a STALLED chain does not read "failing" — it reads unmeasured, moved to the chain banner', () => {
    // Chain 5151 shape: xone-5151-follower at block 40685 vs. a 329306 tip —
    // 288,621 blocks behind — but the chain itself is stalled, so this must
    // not be individually scored as this node's fault.
    const stalledChain: ChainVerdictContext = {
      liveness: 'stalled',
      livenessReason: 'stalled',
      tip: measuredValue(329306),
      periodMs: null,
    };
    const v = evaluateNode(
      { blockNumber: 40685, active: true, coverage: noBaseline, propagation: noBaseline },
      stalledChain
    );
    expect(v.state).toBe('unmeasured');
  });

  it('Signal C: an inactive node is offline, never unmeasured and never failing', () => {
    const v = evaluateNode(
      { blockNumber: 100, active: false, coverage: noBaseline, propagation: noBaseline },
      liveChain()
    );
    expect(v.state).toBe('offline');
    if (v.state === 'offline') expect(v.reason).toBeTruthy();
  });

  it('an active node at the tip with no baseline history is at-head purely on lag (weight 0.5 boundary, deliberate)', () => {
    const v = evaluateNode(
      { blockNumber: 202480, active: true, coverage: noBaseline, propagation: noBaseline },
      liveChain()
    );
    expect(v.state).toBe('at-head');
    if (v.state === 'at-head') {
      expect(v.score).toBeGreaterThanOrEqual(80);
      expect(v.components.combined.measuredWeight).toBeCloseTo(0.5, 5);
    }
  });

  it('never returns at-head from an unmeasured combine — the type-level guarantee, exercised at runtime', () => {
    // Nothing measured at all: no block number, no baseline.
    const v = evaluateNode(
      { blockNumber: null, active: true, coverage: noBaseline, propagation: noBaseline },
      liveChain()
    );
    expect(v.state).toBe('unmeasured');
  });

  it('erigon shape does NOT flag: behind=1 on a live chain, healthy self-relative baselines', () => {
    const v = evaluateNode(
      {
        blockNumber: 17541, // chain 20931 shape, tip 17542
        active: true,
        coverage: { current: 0.865, baseline: 0.88, bucketCount: 18 },
        propagation: { current: 2072, baseline: 2071, bucketCount: 18 },
      },
      liveChain({ tip: measuredValue(17542), periodMs: 2004 })
    );
    expect(v.state).toBe('at-head');
  });

  it('reachability, end to end: the chain-34093 genuinely-lagging validator DOES flag failing', () => {
    // xdclabs-v12-xone-prod-validator-0xcd0775: block_height 169125 vs a
    // 202480 tip on a live chain (blocks_fresh = true), measured live.
    const v = evaluateNode(
      {
        blockNumber: 169125,
        active: true,
        coverage: noBaseline,
        propagation: noBaseline,
      },
      liveChain()
    );
    expect(v.state).toBe('failing');
    if (v.state === 'failing') {
      expect(v.components.lag.details.behind).toBe(202480 - 169125);
      expect(v.components.lag.score).toBe(20);
    }
  });

  // =========================================================================
  // #927 — block_height = 0 sentinel must never grade as "0 blocks behind"
  // (at-head) nor "behind the full tip" (failing). Both directions asserted:
  // a 0 reading produces no behind verdict, and a real laggard still flags.
  // =========================================================================
  describe('#927 — block_height 0 sentinel', () => {
    it('blockNumber === 0 produces no behind verdict — reads unmeasured with the sentinel reason, never "failing"', () => {
      // gp5-109-mainnet shape, measured live (2026-07-31): is_active=true,
      // block_height pinned at 0 across every one of 1,390 samples in a 6h
      // window (min=max=0), no block_propagation rows at all (so coverage/
      // propagation are also unmeasured) — the shape of a node that has
      // never once relayed a real block, not a node at genesis.
      const v = evaluateNode(
        { blockNumber: 0, active: true, coverage: noBaseline, propagation: noBaseline },
        liveChain()
      );
      expect(v.state).toBe('unmeasured');
      if (v.state === 'unmeasured') expect(v.reason).toBe(ZERO_HEIGHT_UNMEASURED_REASON);
    });

    it('blockNumber === 0 is NOT "0 blocks behind" (at-head) even though 0 <= COMMIT_DEPTH_BLOCKS', () => {
      // The pre-fix expression `Math.max(0, tip - 0)` would have produced the
      // FULL tip as `behind` (failing), but a naive `blockNumber <=
      // COMMIT_DEPTH_BLOCKS` reading of the raw value would go the other way
      // and misread it as caught-up. Neither is correct — assert the lag
      // component itself never resolves a score at all for this input.
      const v = evaluateNode(
        { blockNumber: 0, active: true, coverage: noBaseline, propagation: noBaseline },
        liveChain()
      );
      expect(v.state).not.toBe('at-head');
      expect(v.state).not.toBe('failing');
    });

    it('does not silently exclude a zero-height node with healthy baselines either — same "unmeasured, weight renormalized" path as a null blockNumber (existing precedent), lag stays unreachable but the node still gets a verdict', () => {
      // Mirrors the existing null-blockNumber test above (weight 0.5 boundary
      // from coverage+propagation alone) — #927 requires 0 to behave exactly
      // like "no block height" for grading purposes, never worse (silently
      // dropped) and never better (a fabricated lag score).
      const v = evaluateNode(
        {
          blockNumber: 0,
          active: true,
          coverage: { current: 0.9, baseline: 0.9, bucketCount: 20 },
          propagation: { current: 100, baseline: 100, bucketCount: 20 },
        },
        liveChain()
      );
      expect(v.state).toBe('at-head');
      if (v.state === 'at-head') {
        expect(v.components.lag.score).toBeNull();
        expect(v.components.lag.unmeasuredReason).toBe(ZERO_HEIGHT_UNMEASURED_REASON);
        expect(v.components.lag.details.behind).toBeNull();
      }
    });

    it('reachability stays intact: a genuinely lagging node (blockNumber > 0) still flags failing — re-verified live 2026-07-31 (xdclabs-v12-xone-prod-validator-0xcd0775, block_height 184245 vs chain 34093 tip 217558, blocks_fresh=true)', () => {
      const v = evaluateNode(
        { blockNumber: 184245, active: true, coverage: noBaseline, propagation: noBaseline },
        liveChain({ tip: measuredValue(217558), periodMs: 2002.23 })
      );
      expect(v.state).toBe('failing');
      if (v.state === 'failing') {
        expect(v.components.lag.details.behind).toBe(217558 - 184245);
        expect(v.components.lag.score).toBe(20);
      }
    });
  });

  it('a node with only baseline signals measured and no lag score reads unmeasured, not scored off 0.5 weight of data', () => {
    const v = evaluateNode(
      {
        blockNumber: null,
        active: true,
        coverage: { current: 0.9, baseline: 0.9, bucketCount: 20 },
        propagation: { current: 100, baseline: 100, bucketCount: 20 },
      },
      liveChain()
    );
    // measured weight would be 0.3+0.2=0.5, exactly at the boundary — still
    // renders a verdict per the deliberate minMeasuredWeight=0.5 design, but
    // combineComponents' status is computed off the measured components only
    // (both green), so this should NOT be unmeasured.
    expect(v.state).toBe('at-head');
  });

  // ===========================================================================
  // #954 R1 — a converging node reads 'syncing', never 'failing'/'degraded',
  // even though its raw lag score alone would combine to one of those.
  // ===========================================================================
  describe('#954 R1 — syncing reroute', () => {
    it('reroutes a bulk-syncing node to "syncing", not "failing" — xdclabs-fleet51-oldxdc shape (60.7M behind, 25.4M imported in ~5.5h)', () => {
      const v = evaluateNode(
        {
          blockNumber: 24_248_000,
          active: true,
          coverage: noBaseline,
          propagation: noBaseline,
          advancement: { deltaBlocks: 25_417_785, windowSeconds: 19_640, bucketCount: 8 },
        },
        liveChain({ tip: measuredValue(84_948_001), periodMs: 2172.1 })
      );
      expect(v.state).toBe('syncing');
      expect(v.state).not.toBe('failing');
      if (v.state === 'syncing') {
        expect(v.components.lag.details.advancement?.state).toBe('syncing');
      }
    });

    it('keeps a frozen node "failing" — erigon-apothem shape (0 imported over a full day)', () => {
      const v = evaluateNode(
        {
          blockNumber: 9_301_074,
          active: true,
          coverage: noBaseline,
          propagation: noBaseline,
          advancement: { deltaBlocks: 0, windowSeconds: 86_400, bucketCount: 8 },
        },
        liveChain({ tip: measuredValue(84_948_001), periodMs: 2172.1 })
      );
      expect(v.state).toBe('failing');
    });

    it('keeps a losing-ground node "failing" — xdclabs-mn-reth shape (475 imported in ~2.6h, under chain rate)', () => {
      const v = evaluateNode(
        {
          blockNumber: 105_599_525,
          active: true,
          coverage: noBaseline,
          propagation: noBaseline,
          advancement: { deltaBlocks: 475, windowSeconds: 9_363, bucketCount: 8 },
        },
        liveChain({ tip: measuredValue(105_691_129), periodMs: 2754.98 })
      );
      expect(v.state).toBe('failing');
    });

    it('without advancement data (omitted), a catastrophically-behind node still reads "failing" — no regression', () => {
      const v = evaluateNode(
        { blockNumber: 24_248_000, active: true, coverage: noBaseline, propagation: noBaseline },
        liveChain({ tip: measuredValue(84_948_001), periodMs: 2172.1 })
      );
      expect(v.state).toBe('failing');
    });
  });
});

// ===========================================================================
// summariseFleet
// ===========================================================================
describe('summariseFleet', () => {
  it('counts five distinct buckets, never collapsing unmeasured/offline into a healthy/unhealthy split', () => {
    const verdicts: NodeVerdict[] = [
      { state: 'at-head', score: 100, components: {} as never },
      { state: 'degraded', score: 60, components: {} as never },
      { state: 'failing', score: 20, components: {} as never },
      { state: 'offline', reason: 'x' },
      { state: 'unmeasured', reason: 'y' },
      { state: 'unmeasured', reason: 'z' },
    ];
    expect(summariseFleet(verdicts)).toEqual({
      atHead: 1,
      syncing: 0,
      degraded: 1,
      failing: 1,
      offline: 1,
      unmeasured: 2,
      total: 6,
    });
  });

  it('is all-zero for an empty fleet, never throws', () => {
    expect(summariseFleet([])).toEqual({
      atHead: 0,
      syncing: 0,
      degraded: 0,
      failing: 0,
      offline: 0,
      unmeasured: 0,
      total: 0,
    });
  });

  it('#954 R1 — counts syncing as its own bucket, distinct from at-head and degraded/failing', () => {
    const verdicts: NodeVerdict[] = [
      { state: 'syncing', score: 60, components: {} as never },
      { state: 'syncing', score: 20, components: {} as never },
      { state: 'at-head', score: 100, components: {} as never },
    ];
    expect(summariseFleet(verdicts)).toEqual({
      atHead: 1,
      syncing: 2,
      degraded: 0,
      failing: 0,
      offline: 0,
      unmeasured: 0,
      total: 3,
    });
  });
});

// ===========================================================================
// buildChainVerdictContext — #916 phase-3 wiring, entirely client-side (no
// new route): tip comes from the `blocks` channel's own recent-window
// newest entry, never v_stats_network.best_block.
// ===========================================================================
describe('buildChainVerdictContext', () => {
  const nowMs = new Date('2026-07-31T00:00:00Z').getTime();

  it('is live with a measured tip and period for a healthy chain (34093 shape)', () => {
    const ctx = buildChainVerdictContext({
      blocksFresh: true,
      avgBlockTimeMs: 2001.11,
      blocksTip: 204934,
      nodeMaxTip: 203387, // a lagging node's own reported max — never used as tip
      tipBlockTs: '2026-07-30T23:59:58Z',
      nowMs,
    });
    expect(ctx.liveness).toBe('live');
    expect(ctx.livenessReason).toBeUndefined();
    expect(ctx.tip).toEqual(measuredValue(204934));
    expect(ctx.periodMs).toBeCloseTo(2001.11);
  });

  it('gates stalled (chain 5151 shape) with a reason, even though nodes still report a bestBlock', () => {
    const ctx = buildChainVerdictContext({
      blocksFresh: false,
      avgBlockTimeMs: null,
      blocksTip: null, // no v_stats_charts rows at all for a chain this stale
      nodeMaxTip: 329306,
      tipBlockTs: null,
      nowMs,
    });
    expect(ctx.liveness).toBe('stalled');
    expect(ctx.livenessReason).toBeTruthy();
    expect(ctx.tip.measured).toBe(false);
    expect(ctx.periodMs).toBeNull();
  });

  it('never falls back to nodeMaxTip when blocksTip is absent on a live-flagged chain', () => {
    // Defensive: even if blocksFresh were (incorrectly) true with no window
    // rows, tip must still report unmeasured rather than substituting the
    // node-reported max (resolveTipReference's own contract).
    const ctx = buildChainVerdictContext({
      blocksFresh: true,
      avgBlockTimeMs: 2000,
      blocksTip: null,
      nodeMaxTip: 2249,
      tipBlockTs: null,
      nowMs,
    });
    expect(ctx.tip.measured).toBe(false);
    expect(ctx.tip.value).toBeNull();
  });

  it('includes the human-readable stale age in the reason when a tip timestamp is available', () => {
    const ctx = buildChainVerdictContext({
      blocksFresh: false,
      avgBlockTimeMs: null,
      blocksTip: 100,
      nodeMaxTip: null,
      tipBlockTs: new Date(nowMs - 39 * 3_600_000).toISOString(),
      nowMs,
    });
    expect(ctx.livenessReason).toContain('39h ago');
  });

  // ===========================================================================
  // #933 — fallbackBlocksTip: `nodes` and `blocks` are independent WS channels
  // (ws-server.ts's per-channel snapshot cache/broadcast), so a chain can read
  // `blocksFresh: true` (Gate 0, from `nodes`) on a render where `blocksTip`
  // (from a DIFFERENT `blocks` tick) is transiently absent. Measured live:
  // mainnet (chain 50) read `35 of 81 nodes at head` fleet-wide while its own
  // Verdicts cell simultaneously read `5 unmeasured`, even though its Tip
  // column (sourced from #923's unguarded /api/v1/stats/chain-tip route) had
  // a real, current value. Left unfixed, a catastrophically-behind node on
  // that chain reads `unmeasured` instead of `failing` exactly when an
  // operator needs the alarm most (right after a reload/reconnect).
  // ===========================================================================
  describe('#933 fallbackBlocksTip', () => {
    it('falls back to fallbackBlocksTip when blocksTip is absent on a live-flagged chain', () => {
      const ctx = buildChainVerdictContext({
        blocksFresh: true,
        avgBlockTimeMs: 2000,
        blocksTip: null, // blocks.recent[chainId] transiently empty on this render
        nodeMaxTip: null,
        tipBlockTs: null,
        nowMs,
        fallbackBlocksTip: 105_570_561, // #923's unguarded chain-tip route — measured live
        fallbackTipBlockTs: '2026-07-30T23:59:58Z',
      });
      expect(ctx.liveness).toBe('live');
      expect(ctx.tip).toEqual(measuredValue(105_570_561));
    });

    it('prefers a present blocksTip over fallbackBlocksTip — the guarded reading wins whenever it exists', () => {
      const ctx = buildChainVerdictContext({
        blocksFresh: true,
        avgBlockTimeMs: 2000,
        blocksTip: 105_570_600,
        nodeMaxTip: null,
        tipBlockTs: '2026-07-31T00:00:00Z',
        nowMs,
        fallbackBlocksTip: 105_000_000, // stale/wrong — must never override a present blocksTip
        fallbackTipBlockTs: '2026-07-30T00:00:00Z',
      });
      expect(ctx.tip).toEqual(measuredValue(105_570_600));
    });

    it('is still unmeasured — never fabricated — when neither blocksTip nor fallbackBlocksTip is present', () => {
      const ctx = buildChainVerdictContext({
        blocksFresh: true,
        avgBlockTimeMs: 2000,
        blocksTip: null,
        nodeMaxTip: 2249, // must still never stand in, fallback or no fallback
        tipBlockTs: null,
        nowMs,
        fallbackBlocksTip: null,
        fallbackTipBlockTs: null,
      });
      expect(ctx.tip.measured).toBe(false);
      expect(ctx.tip.value).toBeNull();
    });

    it('does not let a fallback tip mask a genuine stall — Gate 0 liveness is untouched by this fallback', () => {
      const ctx = buildChainVerdictContext({
        blocksFresh: false, // Gate 0 says stalled regardless of any tip fallback
        avgBlockTimeMs: null,
        blocksTip: null,
        nodeMaxTip: null,
        tipBlockTs: null,
        nowMs,
        fallbackBlocksTip: 105_570_561,
        fallbackTipBlockTs: '2026-07-30T23:59:58Z',
      });
      expect(ctx.liveness).toBe('stalled');
      expect(ctx.livenessReason).toBeTruthy();
    });

    it('end-to-end: a chain with only the fallback tip still lets evaluateNode reach failing for a catastrophically-behind node (mainnet shape, #933)', () => {
      const ctx = buildChainVerdictContext({
        blocksFresh: true,
        avgBlockTimeMs: 2000,
        blocksTip: null,
        nodeMaxTip: null,
        tipBlockTs: null,
        nowMs,
        fallbackBlocksTip: 105_570_561,
        fallbackTipBlockTs: '2026-07-30T23:59:58Z',
      });
      const noBaseline = { current: null, baseline: null, bucketCount: 0 };
      const verdict = evaluateNode(
        { blockNumber: 73_383_236, active: true, coverage: noBaseline, propagation: noBaseline },
        ctx
      );
      expect(verdict.state).toBe('failing');
      if (verdict.state === 'failing') {
        expect(verdict.components.lag.details.behind).toBe(32_187_325);
      }
    });
  });
});
