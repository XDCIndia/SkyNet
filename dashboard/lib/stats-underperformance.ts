/**
 * Underperformance detection for /stats — #913 phase 3.
 *
 * All pure functions (this project's vitest runs in 'node', no jsdom — same
 * precedent as `paginateNodes`/`nodeRowKey` in components/stats/StatsNodeTable.tsx
 * and the helpers in lib/stats-row.ts). Every unmeasured/measured branch
 * reuses lib/measured-contract.ts's `Measured<T>`/`ComponentInput`/
 * `combineComponents` rather than inventing a third ad hoc pattern.
 *
 * ── The governing rule (non-negotiable) ─────────────────────────────────
 * No absolute threshold may be applied to any ethstats-derived per-node
 * telemetry except `block_height` and `last_seen` — the only two
 * client-invariant quantities in the payload. Two threshold sets were tried
 * against production and rejected before this module was written:
 *
 *   - `propagation p50 > block period` flagged every erigon node, forever.
 *     Erigon carries a *constant* one-block-period reporting offset (its
 *     staged-sync head commit lands on the next stage-loop iteration) —
 *     measured stationary to a 7 ms spread across 18 consecutive 5-min
 *     buckets on chain 20931 (p50 2072 ms, block period ~2005 ms), and
 *     reproduced independently on chain 34093 (p50 2045 ms, period ~2006 ms,
 *     cohort p50 10 ms). Ranked by consistency, erigon was the *tightest*
 *     node on the chain (p99/p50 1.05) while this rule called it failing.
 *   - `p99/p50 dispersion` scored a genuinely-bad reth node 3.07 — the
 *     *best* on chain 34093 — because the ratio explodes whenever a healthy
 *     node's p50 is small (geth p50 10 ms -> ratio 76-130).
 *   - `coverage < 0.5` is a permanent reth artifact: its coverage ceiling is
 *     0.579 across 34 consecutive 15-min buckets over 4 h; it never reaches
 *     0.9 anywhere.
 *   - `peers == 0` is a reth reporting artifact — two reth nodes at
 *     `peers=0` were at the chain tip. XDPoS consensus-only peers are also
 *     invisible to standard peer counts. Peers is informational only, never
 *     graded (see the render layer's tooltip, not this module).
 *
 * Client-invariance is the test a signal must pass before it may carry a
 * verdict: `block_height` passes by construction (a node either holds block
 * N or it does not); `last_seen` passes because it is measured server-side.
 * Nothing else does — which is why Signal B below is deliberately
 * self-relative (each node vs. its own trailing baseline) rather than
 * cross-client.
 *
 * One carve-out to "passes by construction" (#927): ethstats overloads the
 * literal value `0` as its own "no height reported" sentinel — the same
 * value a node would report if it genuinely held only the genesis block.
 * Measured live: 7 of 124 nodes sat at exactly `block_height = 0` across
 * every sample in a 6h window (13,013/13,013 for three chain-5151 nodes),
 * never once ticking up — unlike a real genesis resync, which climbs (the
 * 34093 validator was observed at ~36k and rising). `behind` must therefore
 * treat `blockNumber === 0` the same as `blockNumber == null` (see
 * `evaluateNode`), never as "0 blocks behind" (at-head) nor as "behind the
 * full tip" (failing) — both are a fabricated verdict from a value that was
 * never a real height.
 *
 * ── Gate 0 — chain liveness (must run before any node is scored) ───────
 * Chain 5151 measured: tip block_ts ~39 h stale, 12 "active" nodes, every
 * one reporting `behind = 0` against a stale reference. A lag-only rule
 * reads all twelve as healthy while the chain has been dead for over a day.
 * `deriveChainLiveness` below reuses `v_stats_network.blocks_fresh`
 * (already computed, already replay-guarded — see the view's own 1 h
 * freshness window) rather than re-deriving staleness. `evaluateNode`
 * short-circuits every node on a stalled chain to `unmeasured` — badness
 * moves to the chain-level banner, never disappears.
 *
 * ── Signal A — lag vs the true chain tip (PRIMARY, the only absolute
 * verdict) ───────────────────────────────────────────────────────────────
 * The tip reference MUST be `max(stats_blocks.number)` for the chain, never
 * `v_stats_network.best_block` (`resolveTipReference`'s `blocksTip` vs.
 * `nodeMaxTip`): `best_block` is `max(block_height)` over *reporting nodes*,
 * so the worst node can never be behind a tip it helps define. Measured on
 * chain 20250: v_stats_network.best_block = 2,249 (the one reporting node's
 * own height) vs. max(stats_blocks.number) = 12,854 — an understatement of
 * 10,605 blocks that would read every node on that chain as `behind = 0`.
 *
 * Thresholds, each derived from measured data or shipped code, none invented:
 *   - `COMMIT_DEPTH_BLOCKS = 3` — XDPoS v2 commit depth. Measured live
 *     (`block_height - last_committed_number` restricted to `is_active`
 *     nodes): min = p50 = max = 3 across every reporting node on chains
 *     5151/20931/34093/20250 at once (27 nodes, single value). tip-3 *is*
 *     the committed head; nothing can be closer.
 *   - `SKEW_TOLERANCE_S = 30` — `MAX_BLOCK_FUTURE_SKEW_SECONDS`
 *     (lib/ethstats-ingest.ts:450), the tolerance the ingest pipeline
 *     itself already treats as the boundary of clock noise.
 *   - `MAX_MEASURABLE_LAG_S = 600` — `MAX_BLOCK_AGE_SECONDS`
 *     (lib/ethstats-ingest.ts:441). Beyond this the node's block is older
 *     than the window this system records a block in at all.
 *
 * `lagSeconds = behind * periodMs / 1000`, where `periodMs` is
 * `v_stats_network.avg_block_time_ms` — measured, not asserted (~2005 ms on
 * 20931, ~2006 ms on 34093 at query time).
 *
 * ── Signal B — coverage/propagation vs each node's OWN 24 h baseline
 * (self-relative only) ───────────────────────────────────────────────────
 * Source: `skynet.block_propagation`. Immune to all four artifacts above
 * because each node's own quirks (erigon's offset, besu's/reth's coverage
 * ceilings) are absorbed into its own baseline — nothing here is ever
 * compared across clients or against a constant.
 *   - `degraded` when `current < COVERAGE_DEGRADE_RATIO * baseline` (0.7x);
 *     `failing` when `< COVERAGE_FAIL_RATIO * baseline` (0.4x).
 *   - Propagation p50 is inverted (lower is better): `degraded` when
 *     `current > PROPAGATION_DEGRADE_RATIO * baseline` (1.5x, as specified).
 *     `PROPAGATION_FAIL_RATIO` (2.5x) is NOT separately measured in the
 *     plan this module implements — it is the algebraic mirror of
 *     `1 / COVERAGE_FAIL_RATIO` (the same relationship the plan states
 *     explicitly for the degrade cut, 1/0.7 ~= 1.43 rounded to "1.5" in
 *     prose). Flag this for confirmation against a future measurement if
 *     the propagation-failing badge is ever the deciding signal for a node
 *     that Signal A does not already independently flag.
 *   - `< MIN_BASELINE_BUCKETS (8)` buckets of history -> `unmeasured`,
 *     never a fabricated "stable" reading.
 *
 * Stated limitation (kept, not worked around): self-relative cannot detect
 * a node that has been bad since before its baseline window — a
 * persistently broken node has a broken baseline and reads "stable". This
 * is precisely why Signal A carries the absolute verdict; the two are
 * complementary and neither is sufficient alone.
 *
 * ── Combining ────────────────────────────────────────────────────────────
 * `combineComponents()` (lib/measured-contract.ts). Weights: lag 0.5,
 * coverage-vs-own-baseline 0.3, propagation-vs-own-baseline 0.2.
 * `minMeasuredWeight` stays at the module default (0.5): because lag alone
 * is weight 0.5, a node with ONLY lag measured sits exactly at the boundary
 * and still gets a verdict — deliberate. Raising it would make the alarm
 * unreachable for clients that report no baseline-able telemetry, the
 * failure mode already hit twice this month by other false-alarm fixes.
 *
 * ── Unmeasured / offline, kept apart ────────────────────────────────────
 * `NodeVerdict` is a discriminated union: 'at-head' | 'degraded' | 'failing'
 * carry `score`; 'unmeasured' and 'offline' carry `reason`. There is no path
 * from a stalled chain or an unmeasured combine to 'at-head'. A node that
 * cannot be evaluated reads unmeasured with a reason — never healthy, never
 * underperforming.
 */

import {
  measuredValue,
  unmeasured,
  combineComponents,
  type Measured,
  type ComponentInput,
  type CombinedScore,
} from './measured-contract';

// -----------------------------------------------------------------------
// Constants — each justified above and repeated inline for anyone reading
// only the constant, not the file header.
// -----------------------------------------------------------------------

/** XDPoS v2 commit depth. Measured live: block_height − last_committed_number
 *  is exactly 3 (min = p50 = max) across every is_active-restricted
 *  reporting node observed. tip−3 *is* the committed head. */
export const COMMIT_DEPTH_BLOCKS = 3;

/** MAX_BLOCK_FUTURE_SKEW_SECONDS (lib/ethstats-ingest.ts:450) — below this,
 *  lag is indistinguishable from NTP/clock noise. */
export const SKEW_TOLERANCE_S = 30;

/** MAX_BLOCK_AGE_SECONDS (lib/ethstats-ingest.ts:441) — beyond this the
 *  node's block has left the measurable set entirely. */
export const MAX_MEASURABLE_LAG_S = 600;

/** Minimum trailing 24h buckets required before a self-relative baseline is
 *  trusted at all; below this the node is unmeasured, never "stable". */
export const MIN_BASELINE_BUCKETS = 8;

/** Signal B, coverage (higher is better): degraded below 0.7x own baseline. */
export const COVERAGE_DEGRADE_RATIO = 0.7;
/** Signal B, coverage: failing below 0.4x own baseline. */
export const COVERAGE_FAIL_RATIO = 0.4;
/** Signal B, propagation p50 (lower is better, inverted): degraded above 1.5x
 *  own baseline — as specified. */
export const PROPAGATION_DEGRADE_RATIO = 1.5;
/** Signal B, propagation: failing above 2.5x own baseline. Not independently
 *  measured — the algebraic mirror of 1 / COVERAGE_FAIL_RATIO, matching the
 *  same inversion relationship the spec states explicitly for the degrade
 *  cut (see file header). */
export const PROPAGATION_FAIL_RATIO = 1 / COVERAGE_FAIL_RATIO;

export const LAG_WEIGHT = 0.5;
export const COVERAGE_WEIGHT = 0.3;
export const PROPAGATION_WEIGHT = 0.2;

// -----------------------------------------------------------------------
// Gate 0 — chain liveness.
// -----------------------------------------------------------------------

export type ChainLiveness = 'live' | 'stalled' | 'unknown';

/**
 * Reuses `v_stats_network.blocks_fresh` (already computed, already
 * replay-guarded, already the boundary #523 chose: "no guarded fresh block
 * in 1h") rather than re-deriving staleness from `tipBlockTsMs` — the latter
 * is accepted only for building a human-readable age in `chainStalledReason`
 * below, never as a second independent gate (two staleness definitions
 * disagreeing would be its own bug class).
 *
 * `'unknown'` (blocksFresh not present at all) is deliberately distinct from
 * `'live'`: a caller that hasn't wired this signal yet must not be silently
 * treated as "confirmed live".
 */
export function deriveChainLiveness(input: {
  blocksFresh: boolean | null | undefined;
}): ChainLiveness {
  if (input.blocksFresh === false) return 'stalled';
  if (input.blocksFresh === true) return 'live';
  return 'unknown';
}

/**
 * Human-readable Gate-0 reason, e.g. for chain 5151's ~39h-stale tip. `null`
 * tipBlockTsMs falls back to the generic reason text (the tip age itself is
 * unmeasured, but the gate's meaning is not).
 */
export function chainStalledReason(tipBlockTsMs: number | null | undefined, nowMs: number): string {
  const base = 'chain tip has not advanced in over an hour — node lag cannot be evaluated against a stalled reference';
  if (tipBlockTsMs == null || !Number.isFinite(tipBlockTsMs)) return base;
  const hours = (nowMs - tipBlockTsMs) / 3_600_000;
  if (!Number.isFinite(hours) || hours < 1) return base;
  return `${base} (last block ${Math.round(hours)}h ago)`;
}

// -----------------------------------------------------------------------
// Signal A inputs — block period and tip reference.
// -----------------------------------------------------------------------

/**
 * `v_stats_network.avg_block_time_ms` is null on every stalled chain (no
 * fresh blocks to derive an interval from) and can be null/non-finite for
 * other data-shape reasons; never coerce that to a fabricated period.
 */
export function measuredBlockPeriodMs(chain: { avgBlockTimeMs: number | null | undefined }): Measured<number> {
  if (chain.avgBlockTimeMs == null || !Number.isFinite(chain.avgBlockTimeMs) || chain.avgBlockTimeMs <= 0) {
    return unmeasured<number>(
      'no measured block period for this chain (avg_block_time_ms is null — true on every stalled chain)'
    );
  }
  return measuredValue(chain.avgBlockTimeMs);
}

export interface TipResolution {
  /** The ONLY valid lag reference: max(stats_blocks.number). Never falls
   *  back to nodeMaxTip (v_stats_network.best_block) even when blocksTip is
   *  unmeasured — that field is self-referential over reporting nodes and
   *  understated chain 20250's tip by 10,605 blocks when used as one. */
  tip: Measured<number>;
  /** blocksTip − nodeMaxTip; null unless both sides are present. */
  disagreementBlocks: number | null;
  /** True when the two disagree by more than commit depth — surface as a
   *  chain-level "tip disagreement" note, never silently reconciled. */
  disagreesBeyondCommitDepth: boolean;
}

export function resolveTipReference(input: {
  blocksTip: number | null | undefined;
  nodeMaxTip: number | null | undefined;
  commitDepth?: number;
}): TipResolution {
  const commitDepth = input.commitDepth ?? COMMIT_DEPTH_BLOCKS;
  const disagreementBlocks =
    input.blocksTip != null && input.nodeMaxTip != null ? input.blocksTip - input.nodeMaxTip : null;
  return {
    tip:
      input.blocksTip != null
        ? measuredValue(input.blocksTip)
        : unmeasured<number>(
            'no stats_blocks rows for this chain to derive a tip from — v_stats_network.best_block must not stand in (measured a 10,605-block understatement on chain 20250)'
          ),
    disagreementBlocks,
    disagreesBeyondCommitDepth: disagreementBlocks != null && Math.abs(disagreementBlocks) > commitDepth,
  };
}

// -----------------------------------------------------------------------
// Signal A — lag vs the tip.
// -----------------------------------------------------------------------

/**
 * #954 R1 — a node's own observed block-height advancement over a trailing
 * window (skynet.node_metrics, via /api/v1/stats/node-advancement), used
 * ONLY to classify an already-lagging node (beyond clock-noise tolerance)
 * instead of asserting "not importing" for every such node regardless of
 * whether it is actually stuck. `bucketCount` reuses the SAME 15-min bucket
 * definition and `MIN_BASELINE_BUCKETS` minimum Signal B already established
 * below — not a second invented minimum-history rule.
 */
export interface NodeAdvancementInput {
  /** Blocks gained between the earliest and latest non-zero-height sample
   *  in the window, or null when there is nothing to derive a delta from. */
  deltaBlocks: number | null;
  /** Wall-clock span (seconds) actually covered by those samples — the real
   *  span, never a nominal 24h (a node with 3h of history yields a ~3h
   *  window). */
  windowSeconds: number | null;
  /** Count of 15-min buckets with at least one non-zero-height sample. */
  bucketCount: number;
}

export type LagAdvancementState = 'frozen' | 'losing-ground' | 'syncing';

export interface LagAdvancement {
  state: LagAdvancementState;
  /** blocks/hour this node itself advanced, for human-readable copy. */
  nodeBlocksPerHour: number;
  /** blocks/hour the CHAIN produces, from its own measured block period —
   *  the only basis this classification uses; never a constant. */
  chainBlocksPerHour: number;
}

/**
 * The only boundary this classification uses: whether the node's own
 * import rate is at or above the CHAIN's own measured production rate
 * (1000/periodMs blocks/sec). Not an invented constant — three have already
 * been falsified in this programme (see this module's file header) — this
 * is a direct comparison to a rate the chain itself is already measured to
 * produce at. A node importing at or above that rate will converge no
 * matter how far behind it currently is; one importing slower than that
 * never will while the gap persists.
 */
function classifyAdvancement(deltaBlocks: number, windowSeconds: number, periodMs: number): LagAdvancement {
  const nodeRateBps = deltaBlocks / windowSeconds;
  const chainRateBps = 1000 / periodMs;
  const state: LagAdvancementState = nodeRateBps <= 0 ? 'frozen' : nodeRateBps >= chainRateBps ? 'syncing' : 'losing-ground';
  return {
    state,
    nodeBlocksPerHour: nodeRateBps * 3600,
    chainBlocksPerHour: chainRateBps * 3600,
  };
}

export interface LagDetails {
  behind: number | null;
  lagSeconds: number | null;
  periodMs: number | null;
  /** #954 R1 — null when not classified: either the lag is within the
   *  commit-depth/clock-noise floor (nothing to classify) or there is not
   *  enough sampled history yet (see `classifyAdvancement`'s callers). Never
   *  fabricated from too little data. */
  advancement: LagAdvancement | null;
}

/**
 * `behind` must already be computed against `resolveTipReference(...).tip`
 * (never `v_stats_network.best_block`) by the caller — this function only
 * turns a block-count lag into a verdict-shaped ComponentInput.
 */
export function evaluateLag(input: {
  behind: number | null;
  periodMs: number | null;
  /** #954 R1 — optional: a caller that has not wired this yet (or a node
   *  with too little sampled history) gets the same conservative fallback
   *  wording this module used before the fix, never a fabricated frozen/
   *  losing-ground/syncing claim. */
  advancement?: NodeAdvancementInput;
}): ComponentInput<LagDetails> {
  const { behind, periodMs, advancement } = input;
  const lagSeconds = behind != null && periodMs != null ? (behind * periodMs) / 1000 : null;
  const details: LagDetails = { behind, lagSeconds, periodMs, advancement: null };
  const key = 'lag';
  const weight = LAG_WEIGHT;

  if (behind == null) {
    return { key, weight, score: null, unmeasuredReason: 'node reports no block height', details };
  }
  if (behind <= COMMIT_DEPTH_BLOCKS) {
    return { key, weight, score: 100, details };
  }
  if (periodMs == null) {
    // "Fall back to the block-count form": the 3-block floor above needed no
    // period and is still evaluable; going further (degraded vs. failing)
    // needs a time threshold this chain doesn't currently have (true on
    // every stalled chain, where Gate 0 has already intercepted the node
    // before this function runs — this branch is the defensive remainder
    // for a live chain with no measured period).
    return {
      key,
      weight,
      score: null,
      unmeasuredReason:
        'chain block period is not measured (avg_block_time_ms is null); lag exceeds the XDPoS commit-depth floor but cannot be classified degraded/failing without a time threshold',
      details,
    };
  }
  if (lagSeconds! <= SKEW_TOLERANCE_S) {
    return { key, weight, score: 90, details }; // beyond commit depth but within clock-noise tolerance
  }

  // #954 R1: beyond clock-noise tolerance, classify frozen/losing-ground/
  // syncing whenever there is enough sampled history to trust a rate —
  // reuses MIN_BASELINE_BUCKETS (Signal B's own minimum), never a second
  // invented threshold. This does not change the numeric score below (the
  // existing degraded/failing bands are untouched) — it only attaches the
  // honest mechanism `componentReason` (lib/fleet-verdict.ts) needs so a
  // bulk-syncing node is never described as "not importing", and lets
  // `evaluateNode` reroute a genuinely-converging node out of degraded/
  // failing entirely (see the 'syncing' terminal state there).
  if (
    advancement &&
    advancement.deltaBlocks != null &&
    advancement.windowSeconds != null &&
    advancement.windowSeconds > 0 &&
    advancement.bucketCount >= MIN_BASELINE_BUCKETS
  ) {
    details.advancement = classifyAdvancement(advancement.deltaBlocks, advancement.windowSeconds, periodMs);
  }

  if (lagSeconds! <= MAX_MEASURABLE_LAG_S) {
    return { key, weight, score: 60, details }; // degraded
  }
  return { key, weight, score: 20, details }; // failing
}

// -----------------------------------------------------------------------
// Signal B — self-relative baseline (coverage / propagation).
// -----------------------------------------------------------------------

export interface BaselineDetails {
  metric: 'coverage' | 'propagation';
  current: number | null;
  baselineMedian: number | null;
  bucketCount: number;
  ratio: number | null;
}

/**
 * Never compares across clients or against a constant — `baseline` MUST be
 * this same node's own trailing-24h median (excluding the last 30 min,
 * requiring >= MIN_BASELINE_BUCKETS). Two distinct "no score" causes are
 * disambiguated by the caller via `unmeasuredReason` (not enough baseline
 * history vs. no current sample), per the plan's requirement that
 * "samples == 0" causes not be collapsed together.
 */
export function evaluateVsOwnBaseline(input: {
  key: string;
  weight: number;
  metric: 'coverage' | 'propagation';
  current: number | null;
  baseline: number | null;
  bucketCount: number;
  unmeasuredReason?: string;
}): ComponentInput<BaselineDetails> {
  const { key, weight, metric, current, baseline, bucketCount } = input;
  const details: BaselineDetails = { metric, current, baselineMedian: baseline, bucketCount, ratio: null };

  if (bucketCount < MIN_BASELINE_BUCKETS || baseline == null) {
    return {
      key,
      weight,
      score: null,
      unmeasuredReason: input.unmeasuredReason ?? 'not enough history to establish a baseline for this node',
      details,
    };
  }
  if (current == null) {
    return {
      key,
      weight,
      score: null,
      unmeasuredReason: input.unmeasuredReason ?? 'no current sample for this metric in the latest bucket',
      details,
    };
  }
  if (baseline <= 0) {
    return {
      key,
      weight,
      score: null,
      unmeasuredReason: 'baseline is zero — ratio to it is undefined',
      details,
    };
  }

  const ratio = current / baseline;
  details.ratio = ratio;

  let score: number;
  if (metric === 'coverage') {
    // Higher is better.
    if (ratio < COVERAGE_FAIL_RATIO) score = 20;
    else if (ratio < COVERAGE_DEGRADE_RATIO) score = 60;
    else score = 100;
  } else {
    // Propagation p50: lower is better, comparison inverted.
    if (ratio > PROPAGATION_FAIL_RATIO) score = 20;
    else if (ratio > PROPAGATION_DEGRADE_RATIO) score = 60;
    else score = 100;
  }
  return { key, weight, score, details };
}

// -----------------------------------------------------------------------
// evaluateNode — Gate 0 + Signal C (offline) + Signal A + Signal B combined.
// -----------------------------------------------------------------------

export interface ChainVerdictContext {
  liveness: ChainLiveness;
  /** Gate-0 reason, required whenever liveness === 'stalled'. */
  livenessReason?: string;
  /** resolveTipReference(...).tip — never a raw v_stats_network.best_block. */
  tip: Measured<number>;
  periodMs: number | null;
}

/**
 * #916/#913 phase-3 wiring: builds a chain's `ChainVerdictContext` entirely
 * from data the client already has on the WS `nodes`/`blocks` payloads — NO
 * new server route is needed for this half of the wiring (only Signal B's
 * per-node 24h baselines require one; see the standalone
 * `/api/v1/stats/node-baselines` route, same "avoid lib/stats-payload.ts"
 * precedent as phase 2's xdpos-panel route).
 *
 * Three inputs, each already verified present on the client:
 *   - `blocksFresh` / `avgBlockTimeMs`: `StatsNetworkSummary` fields already
 *     mapped by `buildNodesMessageData` (lib/stats-payload.ts) — no change
 *     needed there.
 *   - `blocksTip`: the newest entry of the `blocks` channel's per-chain
 *     `recent` window (`blocks.recent[chainId]?.[0]?.number`). That window
 *     is `v_stats_charts`, itself windowed to
 *     `first_seen_at >= now() - 1h AND block_ts >= first_seen_at - 10min`
 *     (schema-skynet.sql) — the exact same guard `v_stats_network.blocks_fresh`
 *     uses to decide freshness. So `recent[chainId][0].number` for a fresh
 *     chain IS `max(stats_blocks.number)` under that guard — never
 *     `v_stats_network.best_block` (see `resolveTipReference`'s doc comment
 *     for why that field would understate by thousands of blocks).
 *
 * `nodeMaxTip` is passed through to `resolveTipReference` purely for its
 * disagreement diagnostics — it never contributes to `tip` itself.
 *
 * ── #933: `fallbackBlocksTip` ───────────────────────────────────────────
 * `nodes` and `blocks` are two independent WS channels, cached and
 * broadcast independently (ws-server.ts's per-channel `lastChannelFrames`,
 * each with its own snapshot-or-refresh path on (re)connect). A client can
 * therefore observe a `nodes` tick newer than its `blocks` tick (or vice
 * versa) — `blocksFresh` (from `nodes`) can read `true` for a chain while
 * `blocks.recent[chainId]` (a DIFFERENT tick) is transiently empty or
 * stale. Measured live on chain 50 (mainnet, #933): the fleet verdict read
 * the chain as live and `35 of 81 nodes at head`, yet the chain board's
 * Verdicts cell read `5 unmeasured` for mainnet — because `blocksTip` was
 * absent on that render even though the chain was genuinely live and a
 * `geth-mainnet-*` node was ~32M blocks behind. Left unfixed, this reads a
 * catastrophically-behind node as merely unmeasured instead of failing,
 * exactly when an operator most needs the alarm (right after a reload or
 * reconnect during an incident).
 *
 * `fallbackBlocksTip` is the SAME `max(stats_blocks.number)` reading,
 * sourced from the already-fetched, UNGUARDED `/api/v1/stats/chain-tip`
 * route (#923) that `ChainBoard`/`ChainLivenessBanner` already call for
 * every live chain — still `stats_blocks`-derived, never
 * `v_stats_network.best_block`, so this does not reopen the chain-20250
 * understatement `resolveTipReference` guards against. It is consulted
 * ONLY when `blocksTip` itself is absent, and never overrides a present
 * `blocksTip` (the guarded reading is preferred whenever it exists — it is
 * the one whose freshness is cross-checked against `blocksFresh` by
 * construction).
 */
export function buildChainVerdictContext(input: {
  blocksFresh: boolean | null | undefined;
  avgBlockTimeMs: number | null | undefined;
  blocksTip: number | null | undefined;
  nodeMaxTip: number | null | undefined;
  /** ISO timestamp of `blocksTip`'s own block, if any — feeds the
   *  human-readable "last block Nh ago" Gate-0 reason. */
  tipBlockTs: string | null | undefined;
  nowMs: number;
  /** #933 — see the doc comment above. Only consulted when `blocksTip` is
   *  null/undefined; a `blocksTip` of `null` because the chain genuinely has
   *  no fresh rows (a real stall) still lets Gate 0's `stalled` state win
   *  via `blocksFresh`, this fallback does not change that. */
  fallbackBlocksTip?: number | null;
  /** ISO timestamp paired with `fallbackBlocksTip`, same role as `tipBlockTs`. */
  fallbackTipBlockTs?: string | null;
}): ChainVerdictContext {
  const liveness = deriveChainLiveness({ blocksFresh: input.blocksFresh });
  const usingFallback = input.blocksTip == null && input.fallbackBlocksTip != null;
  const effectiveBlocksTip = input.blocksTip ?? input.fallbackBlocksTip ?? null;
  const effectiveTipBlockTs = usingFallback ? input.fallbackTipBlockTs ?? null : input.tipBlockTs;
  const tipBlockTsMs =
    effectiveTipBlockTs != null ? new Date(effectiveTipBlockTs).getTime() : null;
  const { tip } = resolveTipReference({ blocksTip: effectiveBlocksTip, nodeMaxTip: input.nodeMaxTip });
  const periodMs = measuredBlockPeriodMs({ avgBlockTimeMs: input.avgBlockTimeMs }).value;

  return {
    liveness,
    ...(liveness === 'stalled'
      ? { livenessReason: chainStalledReason(tipBlockTsMs, input.nowMs) }
      : {}),
    tip,
    periodMs,
  };
}

export interface NodeBaselineInput {
  current: number | null;
  baseline: number | null;
  bucketCount: number;
  unmeasuredReason?: string;
}

export interface NodeVerdictInput {
  /** Node's self-reported chain height. `0` is ethstats' own "no height
   *  reported" sentinel, not a real height at genesis — see `ZERO_HEIGHT_UNMEASURED_REASON`
   *  and the file header (#927). `evaluateNode` special-cases it; do not
   *  pre-filter it out before calling this function, or the "unmeasured,
   *  reason named" outcome required by #927 is lost. */
  blockNumber: number | null;
  /** Signal C: reuses the already-shipped is_active ladder (last_seen >= now
   *  - 5min) — this module does not re-derive staleness. */
  active: boolean;
  coverage: NodeBaselineInput;
  propagation: NodeBaselineInput;
  /** #954 R1 — see `NodeAdvancementInput`. Optional; omitted means this
   *  node's lag (if it flags at all) keeps the pre-fix conservative wording
   *  rather than a fabricated frozen/losing-ground/syncing claim. */
  advancement?: NodeAdvancementInput;
}

/**
 * #927: ethstats sends the literal value `0` both when a client has not
 * reported a height at all and (in principle) for a node that holds only
 * the genesis block — the two are indistinguishable from this field alone,
 * and in production the pattern is the former: a node genuinely resyncing
 * from genesis reports a climbing height, while every node observed at 0
 * stayed pinned there across 6h/13,013 consecutive samples. `evaluateNode`
 * therefore reads `blockNumber === 0` as "not reported", never as a
 * measured lag of 0 (at-head) or the full tip (failing). Refined from the
 * issue's suggested copy to drop the "in every sample" claim this function
 * cannot itself verify — it sees only the latest reported value.
 */
export const ZERO_HEIGHT_UNMEASURED_REASON =
  'node reports block height 0 — ethstats also uses 0 to mean "no height reported", indistinguishable from a node at genesis, so this reading cannot be graded as lag';

export interface VerdictComponents {
  lag: ComponentInput<LagDetails>;
  coverage: ComponentInput<BaselineDetails>;
  propagation: ComponentInput<BaselineDetails>;
  combined: CombinedScore;
}

/**
 * Six terminal states, never collapsed into each other:
 *   - 'at-head' | 'syncing' | 'degraded' | 'failing' carry a numeric `score`
 *     (the combineComponents() overall score, 0-100).
 *   - 'unmeasured' and 'offline' carry a `reason` string instead — the type
 *     itself makes "unmeasured with no reason" or "healthy with no score"
 *     impossible to construct (the lib/data-state.ts pattern).
 *
 * #954 R1 — 'syncing' is a node whose own lag would otherwise combine to
 * 'degraded'/'failing', but whose OWN observed advancement rate is at or
 * above the chain's own measured production rate (see `LagAdvancement`):
 * it will converge, so it must not be presented as an incident (never
 * counted in `nodes.failing`/`nodes.degraded`, never in the attention
 * list — see lib/fleet-verdict.ts). It is deliberately its own state, not
 * folded into 'at-head': the node genuinely is not at head yet, and
 * `nodes.atHead`'s "X of Y at head" count must stay literally true.
 */
export type NodeVerdict =
  | { state: 'unmeasured'; reason: string }
  | { state: 'offline'; reason: string }
  | { state: 'at-head'; score: number; components: VerdictComponents }
  | { state: 'syncing'; score: number; components: VerdictComponents }
  | { state: 'degraded'; score: number; components: VerdictComponents }
  | { state: 'failing'; score: number; components: VerdictComponents };

export function evaluateNode(node: NodeVerdictInput, chain: ChainVerdictContext): NodeVerdict {
  // Gate 0 runs first and ahead of scoring — a stalled chain has nothing to
  // score any of its nodes against.
  if (chain.liveness === 'stalled') {
    return {
      state: 'unmeasured',
      reason:
        chain.livenessReason ??
        'chain tip has not advanced in over an hour — node lag cannot be evaluated against a stalled reference',
    };
  }

  // Signal C — reporting staleness, ahead of scoring (an offline node has
  // nothing to score either). Reuses the already-shipped is_active ladder;
  // never rendered as "unmeasured" (it WAS measured — it simply isn't
  // reporting) and never as "healthy"/"failing".
  if (!node.active) {
    return { state: 'offline', reason: 'node has not reported within the freshness window (is_active = false)' };
  }

  let lag: ComponentInput<LagDetails>;
  if (!chain.tip.measured) {
    lag = {
      key: 'lag',
      weight: LAG_WEIGHT,
      score: null,
      unmeasuredReason: chain.tip.reason,
      details: { behind: null, lagSeconds: null, periodMs: chain.periodMs, advancement: null },
    };
  } else if (node.blockNumber === 0) {
    // #927: 0 is ethstats' "not reported" sentinel, not a real height — see
    // ZERO_HEIGHT_UNMEASURED_REASON and the file header. Handled ahead of
    // evaluateLag (rather than folded into its `behind == null` branch) so
    // this gets its own accurate reason instead of evaluateLag's generic
    // "node reports no block height", which is reserved for blockNumber
    // being entirely absent.
    lag = {
      key: 'lag',
      weight: LAG_WEIGHT,
      score: null,
      unmeasuredReason: ZERO_HEIGHT_UNMEASURED_REASON,
      details: { behind: null, lagSeconds: null, periodMs: chain.periodMs, advancement: null },
    };
  } else {
    const behind = node.blockNumber != null ? Math.max(0, chain.tip.value - node.blockNumber) : null;
    lag = evaluateLag({ behind, periodMs: chain.periodMs, advancement: node.advancement });
  }

  const coverage = evaluateVsOwnBaseline({
    key: 'coverage',
    weight: COVERAGE_WEIGHT,
    metric: 'coverage',
    current: node.coverage.current,
    baseline: node.coverage.baseline,
    bucketCount: node.coverage.bucketCount,
    unmeasuredReason: node.coverage.unmeasuredReason,
  });
  const propagation = evaluateVsOwnBaseline({
    key: 'propagation',
    weight: PROPAGATION_WEIGHT,
    metric: 'propagation',
    current: node.propagation.current,
    baseline: node.propagation.baseline,
    bucketCount: node.propagation.bucketCount,
    unmeasuredReason: node.propagation.unmeasuredReason,
  });

  const combined = combineComponents([lag, coverage, propagation]);
  const components: VerdictComponents = { lag, coverage, propagation, combined };

  if (combined.overallScore == null || combined.status === 'unknown') {
    return {
      state: 'unmeasured',
      reason: lag.unmeasuredReason ?? 'not enough measured signal to render an underperformance verdict for this node',
    };
  }
  if (combined.status === 'green') return { state: 'at-head', score: combined.overallScore, components };
  // #954 R1 — a node whose OWN observed advancement rate is at or above the
  // chain's own measured production rate will converge; it must not be
  // presented as an incident (see NodeVerdict's own doc comment) even
  // though its raw lag score alone would combine to degraded/failing.
  if (lag.details.advancement?.state === 'syncing') {
    return { state: 'syncing', score: combined.overallScore, components };
  }
  if (combined.status === 'yellow') return { state: 'degraded', score: combined.overallScore, components };
  return { state: 'failing', score: combined.overallScore, components };
}

// -----------------------------------------------------------------------
// Fleet summary — five counts, never four (unmeasured/offline are not a
// healthy/unhealthy split, they are distinct outcomes).
// -----------------------------------------------------------------------

export interface FleetSummary {
  atHead: number;
  /** #954 R1 — behind but converging at or above the chain's own measured
   *  production rate; counted here, never folded into `atHead` (not yet
   *  true) and never into `failing`/`degraded` (not an incident). */
  syncing: number;
  degraded: number;
  failing: number;
  offline: number;
  unmeasured: number;
  total: number;
}

export function summariseFleet(verdicts: readonly NodeVerdict[]): FleetSummary {
  const summary: FleetSummary = {
    atHead: 0,
    syncing: 0,
    degraded: 0,
    failing: 0,
    offline: 0,
    unmeasured: 0,
    total: verdicts.length,
  };
  for (const v of verdicts) {
    switch (v.state) {
      case 'at-head':
        summary.atHead++;
        break;
      case 'syncing':
        summary.syncing++;
        break;
      case 'degraded':
        summary.degraded++;
        break;
      case 'failing':
        summary.failing++;
        break;
      case 'offline':
        summary.offline++;
        break;
      case 'unmeasured':
        summary.unmeasured++;
        break;
    }
  }
  return summary;
}
