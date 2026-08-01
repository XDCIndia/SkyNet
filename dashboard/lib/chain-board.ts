/**
 * Pure helpers behind the /stats chain board (#925 step 3 — "chain board
 * replaces summary tiles + selector").
 *
 * This project's vitest runs in 'node' (no jsdom), so all real logic lives
 * here as directly-testable pure functions — same precedent as
 * lib/stats-underperformance.ts, lib/chain-tip-age.ts, lib/stats-row.ts and
 * lib/chain-identity.ts, all reused (never re-derived) below.
 *
 * ── What this module deliberately does NOT do ───────────────────────────
 * - It never re-derives chain liveness or node lag. `ChainVerdictContext`
 *   (Gate 0 + the true tip) and per-node `NodeVerdict`s (Signal A + Signal B)
 *   come from lib/stats-underperformance.ts's `evaluateNode`/`summariseFleet`
 *   exactly as StatsNodeTable's `resolveNodeVerdict` already calls them — two
 *   independently-computed definitions of "stalled"/"failing" would be a
 *   worse bug than either alone (the epic's own framing, repeated verbatim
 *   in #925's design doc).
 * - It never measures tip age or the trend sparkline from first_seen_at- or
 *   blocks_fresh-guarded sources at rest here — `tipAges` and `blocksCharts`
 *   are supplied by the caller (fetched from `/api/v1/stats/chain-tip` and
 *   the existing `blocks` WS channel respectively); this module only turns
 *   raw inputs into row-shaped, sorted output.
 */

import { measuredValue, unmeasured, type Measured } from './measured-contract';
import { chainIdentity, type ChainIdentity } from './chain-identity';
import { getChainConfig } from './chains';
import { parseClient } from './clients';
import { nodeRowKey } from './stats-freshness';
import { groupNodesByChain, medianGasPrice, uniformCountry } from './stats-row';
import {
  evaluateNode,
  summariseFleet,
  type ChainLiveness,
  type ChainVerdictContext,
  type NodeBaselineInput,
  type NodeVerdict,
  type FleetSummary,
} from './stats-underperformance';
import type { ChainTipAge } from './chain-tip-age';
import type { StatsNetworkSummary, StatsNode } from './hooks/useWebSocket';

// ---------------------------------------------------------------------------
// Per-node verdicts, scoped to one chain's already stale-filtered node list.
// ---------------------------------------------------------------------------

const NO_BASELINE: NodeBaselineInput = { current: null, baseline: null, bucketCount: 0 };

/**
 * Same fallback contract as StatsNodeTable's `resolveNodeVerdict`, but never
 * returns `null` — the board must always have SOME verdict per node (even
 * "unmeasured" with a reason) because it aggregates counts, unlike a table
 * cell that can simply render nothing for a dormant row.
 */
export function computeChainNodeVerdicts(
  nodesOnChain: readonly StatsNode[],
  chainCtx: ChainVerdictContext | undefined,
  nodeBaselines: Record<string, { coverage: NodeBaselineInput; propagation: NodeBaselineInput }> | undefined
): NodeVerdict[] {
  const ctx: ChainVerdictContext = chainCtx ?? {
    liveness: 'unknown',
    tip: unmeasured<number>('chain verdict context has not been wired for this chain yet'),
    periodMs: null,
  };
  return nodesOnChain.map((node) => {
    const baselines = nodeBaselines?.[nodeRowKey(node)];
    return evaluateNode(
      {
        blockNumber: node.blockNumber,
        active: node.active,
        coverage: baselines?.coverage ?? NO_BASELINE,
        propagation: baselines?.propagation ?? NO_BASELINE,
      },
      ctx
    );
  });
}

// ---------------------------------------------------------------------------
// Attention-sort bucket — the design's stated order, never a 5th invented
// category. A chain whose Gate-0 liveness is 'unknown' (never wired) is NOT
// "stalled" (that would fabricate a verdict this system never measured) —
// it falls to 'quiet' unless its nodes independently carry failing/degraded
// verdicts, same as any other chain.
// ---------------------------------------------------------------------------

export type ChainAttentionBucket = 'stalled' | 'failing' | 'degraded' | 'quiet';

export function chainAttentionBucket(liveness: ChainLiveness, summary: FleetSummary): ChainAttentionBucket {
  if (liveness === 'stalled') return 'stalled';
  if (summary.failing > 0) return 'failing';
  if (summary.degraded > 0) return 'degraded';
  return 'quiet';
}

const BUCKET_RANK: Record<ChainAttentionBucket, number> = { stalled: 0, failing: 1, degraded: 2, quiet: 3 };

/** Deterministic ordering within a bucket: worse first (more failing, then
 *  more degraded), chainId as the final tiebreak. */
export function compareChainBoardRows(a: ChainBoardRow, b: ChainBoardRow): number {
  const rankDiff = BUCKET_RANK[a.bucket] - BUCKET_RANK[b.bucket];
  if (rankDiff !== 0) return rankDiff;
  if (a.verdictSummary.failing !== b.verdictSummary.failing) return b.verdictSummary.failing - a.verdictSummary.failing;
  if (a.verdictSummary.degraded !== b.verdictSummary.degraded) return b.verdictSummary.degraded - a.verdictSummary.degraded;
  return a.chainId - b.chainId;
}

// ---------------------------------------------------------------------------
// Trend — last hour's block cadence, honestly unmeasured rather than a flat
// placeholder that looks like real data.
// ---------------------------------------------------------------------------

/**
 * `blockTimeMs` is `blocks.charts[chainId].blockTime` from the existing
 * `blocks` WS channel (v_stats_charts — guarded to
 * `first_seen_at >= now() - 1h`, the SAME guard Gate 0's `blocksFresh` uses).
 * That shared guard is exactly why an empty/thin array here is trustworthy:
 * a stalling chain's array shrinks toward empty *before* `blocksFresh` flips
 * to false, which is the design's whole point ("flatlines visibly before the
 * 1h boundary trips"). Never fabricates a flat line for a chain with too few
 * points to plot — two points is the minimum a sparkline can honestly draw.
 */
export function deriveChainTrend(input: {
  liveness: ChainLiveness;
  blockTimeMs: ReadonlyArray<number | null> | null | undefined;
}): Measured<number[]> {
  if (input.liveness === 'stalled') {
    return unmeasured<number[]>(
      'chain has not produced a guarded block in the last hour — same boundary as the chain liveness verdict'
    );
  }
  if (input.liveness === 'unknown') {
    return unmeasured<number[]>('chain liveness has not been wired for this chain yet');
  }
  const present = (input.blockTimeMs ?? []).filter((v): v is number => v != null && Number.isFinite(v) && v > 0);
  if (present.length < 2) {
    return unmeasured<number[]>('fewer than 2 blocks observed via stats_blocks in the last hour for this chain');
  }
  return measuredValue(present);
}

// ---------------------------------------------------------------------------
// Verdict summary -> plain-text sentence (for aria-label / expanded text —
// glyphs alone are never the only carrier of this information).
// ---------------------------------------------------------------------------

export interface ClientKeyCount {
  key: string;
  count: number;
}

/** Distinct client keys on a chain's live node list, most-common first — the
 *  content behind the board row's "▤N keys" expansion. Reuses
 *  `parseClient` (lib/clients.ts), never a second client-parsing rule. */
export function chainClientBreakdown(nodesOnChain: readonly StatsNode[]): ClientKeyCount[] {
  const counts = new Map<string, number>();
  for (const n of nodesOnChain) {
    const key = parseClient(n.clientVersion, n.clientType).key;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return Array.from(counts.entries())
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

export function formatVerdictSummary(summary: FleetSummary): string {
  const parts: string[] = [];
  if (summary.failing > 0) parts.push(`${summary.failing} failing`);
  if (summary.degraded > 0) parts.push(`${summary.degraded} degraded`);
  if (summary.offline > 0) parts.push(`${summary.offline} offline`);
  if (summary.unmeasured > 0) parts.push(`${summary.unmeasured} unmeasured`);
  // #954 R1 — syncing (behind, converging) is neither a problem nor
  // confirmed at-head; named on its own rather than folded into either.
  if (summary.syncing > 0) parts.push(`${summary.syncing} syncing`);
  if (summary.atHead > 0) parts.push(`${summary.atHead} at head`);
  return parts.length > 0 ? parts.join(', ') : 'no nodes reporting';
}

// ---------------------------------------------------------------------------
// One chain board row.
// ---------------------------------------------------------------------------

export interface ChainBoardRow {
  chainId: number;
  identity: ChainIdentity;
  /** Count of currently-live (stale-filtered) nodes on this chain. */
  nodeCount: number;
  liveness: ChainLiveness;
  /** Unguarded tip age from `/api/v1/stats/chain-tip` — supplied by the
   *  caller (fetched per chain by the board component); this module never
   *  fetches or re-derives it. */
  tip: Measured<ChainTipAge>;
  verdictSummary: FleetSummary;
  verdictSummaryText: string;
  /** Distinct client implementations reporting on this chain right now,
   *  with counts — expansion-only content (the "▤N keys" disclosure), never
   *  a board column of its own. */
  clientBreakdown: ClientKeyCount[];
  /** `getChainConfig(chainId).explorerBaseUrl != null` — only 50/51 today;
   *  never fabricated for any other chain. */
  hasExplorer: boolean;
  trend: Measured<number[]>;
  /** Relocated from the phase-1 ChainHeaderRow band (#913) — expansion-only
   *  content on the board row, never a board column (unitless on private
   *  nets — see lib/stats-row.ts medianGasPrice's own doc comment). */
  gasPrice: Measured<number>;
  country: Measured<string>;
  bucket: ChainAttentionBucket;
}

export interface BuildChainBoardRowsInput {
  /** The FULL, unfiltered `nodes.network` summaries (every chain id
   *  `v_stats_network` has ever recorded) — used only to decide which chain
   *  ids currently have live nodes (`nodeCount > 0`); see `deadChains` below
   *  for the complementary "no live nodes" disclosure. */
  network: readonly StatsNetworkSummary[];
  /** The FULL, unfiltered `nodes.nodes` list (every chain at once) — must be
   *  the unfiltered WS payload (selected === 'all'), never a single-chain
   *  filtered list, or every chain but one will read as having 0 nodes. */
  nodes: readonly StatsNode[];
  chainVerdictContext: Record<number, ChainVerdictContext>;
  nodeBaselines: Record<string, { coverage: NodeBaselineInput; propagation: NodeBaselineInput }>;
  /** Per-chain unguarded tip age, keyed by chainId — fetched by the caller
   *  (one `/api/v1/stats/chain-tip?chainId=N` request per live chain). A
   *  chain missing from this map (fetch not completed yet) reads unmeasured
   *  with a "not yet fetched" reason, never a silent 0/blank. */
  tipAges: Record<number, Measured<ChainTipAge>>;
  /** `blocks.charts` from the WS `blocks` channel (unfiltered), keyed by
   *  chainId as a string (matches the wire shape). */
  blocksCharts: Record<string, { blockTime: ReadonlyArray<number | null> }> | null | undefined;
}

/**
 * Build one row per chain with at least one live (stale-filtered) node,
 * attention-sorted (stalled -> failing -> degraded -> quiet). Chains with
 * zero live nodes are excluded here entirely — see `deadChains`/
 * `deadChainCount` for the collapsed disclosure they belong to instead.
 */
export function buildChainBoardRows(input: BuildChainBoardRowsInput): ChainBoardRow[] {
  const liveChainIds = input.network.filter((s) => s.nodeCount > 0).map((s) => s.chainId);

  const groups = groupNodesByChain(input.nodes.filter((n) => n.chainId != null));
  const nodesByChain = new Map<number, StatsNode[]>();
  for (const g of groups) {
    if (g.chainId != null) nodesByChain.set(g.chainId, g.nodes);
  }

  const rows = liveChainIds.map((chainId): ChainBoardRow => {
    const nodesOnChain = nodesByChain.get(chainId) ?? [];
    const chainCtx = input.chainVerdictContext[chainId];
    const liveness: ChainLiveness = chainCtx?.liveness ?? 'unknown';
    const verdicts = computeChainNodeVerdicts(nodesOnChain, chainCtx, input.nodeBaselines);
    const verdictSummary = summariseFleet(verdicts);
    const tip = input.tipAges[chainId] ?? unmeasured<ChainTipAge>('tip age not yet fetched for this chain');
    const trend = deriveChainTrend({ liveness, blockTimeMs: input.blocksCharts?.[String(chainId)]?.blockTime });

    return {
      chainId,
      identity: chainIdentity(chainId),
      nodeCount: nodesOnChain.length,
      liveness,
      tip,
      verdictSummary,
      verdictSummaryText: formatVerdictSummary(verdictSummary),
      clientBreakdown: chainClientBreakdown(nodesOnChain),
      hasExplorer: getChainConfig(chainId).explorerBaseUrl != null,
      trend,
      gasPrice: medianGasPrice(nodesOnChain),
      country: uniformCountry(nodesOnChain),
      bucket: chainAttentionBucket(liveness, verdictSummary),
    };
  });

  return rows.sort(compareChainBoardRows);
}

// ---------------------------------------------------------------------------
// "N chains have history but no live nodes" disclosure.
// ---------------------------------------------------------------------------

export interface DeadChainEntry {
  chainId: number;
  identity: ChainIdentity;
  /** ISO timestamp of this chain's most recent report, or `null` when
   *  `skynet.nodes` has literally never recorded one (distinct from "we
   *  didn't fetch it yet" — the caller controls that via `lastSeenByChain`
   *  simply not having fetched, which this function cannot tell apart from
   *  "fetched, found nothing"; see the render layer for how that ambiguity
   *  is resolved via a separate loading flag). */
  lastSeen: string | null;
}

/** Chains `v_stats_network` has history for but with zero currently-live
 *  (stale-filtered) nodes. Re-measured from the live payload every render —
 *  never a hardcoded count. */
export function deadChains(
  network: readonly StatsNetworkSummary[],
  lastSeenByChain: Record<string, string | null> | null | undefined
): DeadChainEntry[] {
  return network
    .filter((s) => s.nodeCount === 0)
    .map((s) => ({
      chainId: s.chainId,
      identity: chainIdentity(s.chainId),
      lastSeen: lastSeenByChain?.[String(s.chainId)] ?? null,
    }))
    .sort((a, b) => a.chainId - b.chainId);
}

export function deadChainCount(network: readonly StatsNetworkSummary[]): number {
  return network.filter((s) => s.nodeCount === 0).length;
}
