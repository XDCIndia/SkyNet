/**
 * Fleet verdict line + attention list — #925 step 2.
 *
 * Answers the question today's /stats page structurally cannot: "is
 * anything wrong right now, across the whole fleet" — in one sentence, plus
 * an exceptions-only list of what's wrong. Two real incidents motivate this
 * (measured live, 2026-07-31): chain 5151 stalled ~53h while 11 nodes still
 * reported active, and a 34093 validator sat >160k blocks behind tip for
 * 20+ hours while heartbeating to ethstats. Both are invisible in a per-row
 * census; both are the first two things this module surfaces.
 *
 * Reuses, never re-derives:
 *   - `ChainLiveness` (Gate 0) and `NodeVerdict` (Signal A/B combined) from
 *     lib/stats-underperformance.ts — this module is a pure presentation
 *     layer over those verdicts, not a second definition of "stalled" or
 *     "failing". Two disagreeing definitions of either would be a worse bug
 *     than none (the epic's own framing, repeated in that module's header).
 *   - `Measured<T>` from lib/measured-contract.ts for the one value this
 *     module itself receives as an external fetch result (chain tip age,
 *     via lib/chain-tip-age.ts's own contract) — no third ad hoc shape.
 *
 * ── Non-negotiable: all-clear must be earned ────────────────────────────
 * `buildFleetVerdict` can only reach `'all-clear'` when EVERY chain is
 * positively `'live'` (none `'stalled'`, none `'unknown'`) AND every node is
 * positively `'at-head'` (none `'degraded'`, `'failing'`, `'offline'`, or
 * `'unmeasured'`) AND at least one chain/node was actually evaluated. Any
 * unmeasured evidence — a chain whose Gate 0 was never wired, a node with no
 * baseline — forces `'incomplete'`, never a rounded-up `'all-clear'`. This
 * mirrors `combineComponents`'s own `'unknown'` status (lib/measured-
 * contract.ts): a genuinely bad fleet must still reach `'attention'`, but a
 * merely-under-measured one must never read as good.
 */

import type { ChainLiveness, NodeVerdict, FleetSummary, LagDetails, BaselineDetails } from './stats-underperformance';
import { formatDurationHuman } from './chain-tip-age';
import type { ChainTipAge } from './chain-tip-age';
import type { Measured } from './measured-contract';

// ---------------------------------------------------------------------------
// Chain liveness summary — the chain-scope counterpart of `summariseFleet`'s
// node-scope counts. Three states, never two: a chain whose Gate 0 signal
// was never wired ('unknown') is not the same fact as one confirmed stalled,
// and neither is a synonym for 'live'.
// ---------------------------------------------------------------------------

export interface ChainLivenessSummary {
  total: number;
  live: number;
  stalled: number;
  unknown: number;
}

export function summariseChainLiveness(
  chains: ReadonlyArray<{ liveness: ChainLiveness }>
): ChainLivenessSummary {
  const summary: ChainLivenessSummary = { total: chains.length, live: 0, stalled: 0, unknown: 0 };
  for (const c of chains) {
    if (c.liveness === 'live') summary.live++;
    else if (c.liveness === 'stalled') summary.stalled++;
    else summary.unknown++;
  }
  return summary;
}

// ---------------------------------------------------------------------------
// Fleet verdict — one sentence, one of three levels.
// ---------------------------------------------------------------------------

export type FleetVerdictLevel = 'attention' | 'incomplete' | 'all-clear';

export interface FleetVerdict {
  level: FleetVerdictLevel;
  /** The full sentence — every count it states was positively measured;
   *  every count it omits is zero. Never rounds absence into health. */
  sentence: string;
}

/** Visible glyph+word for each level — shape AND text, colour never the only
 *  signal. Exported so the render layer and tests share one source of truth
 *  for the wording instead of the component inventing its own copy. */
export function fleetVerdictLevelWord(level: FleetVerdictLevel): string {
  switch (level) {
    case 'attention':
      return 'ATTENTION NEEDED';
    case 'incomplete':
      return 'NOT FULLY MEASURED';
    case 'all-clear':
      return 'ALL CLEAR';
  }
}

function pluralize(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

export function buildFleetVerdict(chains: ChainLivenessSummary, nodes: FleetSummary): FleetVerdict {
  if (chains.total === 0 && nodes.total === 0) {
    return { level: 'incomplete', sentence: 'No chains reporting yet — fleet verdict not evaluable.' };
  }

  const hasProblem = chains.stalled > 0 || nodes.failing > 0 || nodes.degraded > 0 || nodes.offline > 0;
  // #954 R1: a node that is still `syncing` (behind, but converging at or
  // above the chain's own measured rate) is not a PROBLEM — it must never
  // push the level to 'attention' — but it also is not confirmed `at-head`,
  // so a fleet with only syncing+at-head nodes left must not round up to
  // 'all-clear' either (the file header's own "all-clear must be earned"
  // rule). It therefore withholds all-clear the same way an unmeasured
  // reading does, without being described as "not fully measured" itself —
  // see the parenthetical clause below, which names it honestly.
  const hasUnmeasured = chains.unknown > 0 || nodes.unmeasured > 0;
  const hasUnresolved = hasUnmeasured || nodes.syncing > 0;

  const level: FleetVerdictLevel = hasProblem ? 'attention' : hasUnresolved ? 'incomplete' : 'all-clear';

  const clauses: string[] = [];
  clauses.push(chains.total > 0 ? `${pluralize(chains.total, 'chain')} reporting` : 'no chains reporting');
  if (chains.stalled > 0) clauses.push(`${chains.stalled} STALLED`);
  if (chains.unknown > 0) clauses.push(`${pluralize(chains.unknown, 'chain')} not evaluable`);
  if (nodes.failing > 0) clauses.push(`${pluralize(nodes.failing, 'node')} failing`);
  if (nodes.degraded > 0) clauses.push(`${pluralize(nodes.degraded, 'node')} degraded`);
  if (nodes.total > 0) clauses.push(`${nodes.atHead} of ${nodes.total} nodes at head`);

  const parenBits: string[] = [];
  if (nodes.unmeasured > 0) parenBits.push(`${nodes.unmeasured} unmeasured`);
  if (nodes.offline > 0) parenBits.push(`${nodes.offline} offline`);
  if (nodes.syncing > 0) parenBits.push(`${pluralize(nodes.syncing, 'node')} syncing — behind but converging, not counted as an exception`);
  const parenText = parenBits.length > 0 ? ` (${parenBits.join(' · ')})` : '';

  const main = clauses.join(' · ');
  const sentence = level === 'all-clear' ? `All clear — ${main}.` : `${main}${parenText}.`;

  return { level, sentence };
}

// ---------------------------------------------------------------------------
// Attention list — exceptions only, fleet-wide. Never lists a healthy row;
// healthy things are exactly what `buildFleetVerdict`'s counts already
// covered. Chain-level stalled entries first (the highest-leverage single
// fact this system measures — an entire chain, not one row), then node-level
// failing/offline/degraded, ranked in that order because a node reporting
// nothing (offline) and a node reporting a frozen height (failing) are both
// more urgent than one merely below its own baseline (degraded).
// ---------------------------------------------------------------------------

export type AttentionEntryKind = 'chain-stalled' | 'node-failing' | 'node-offline' | 'node-degraded';

export interface AttentionEntry {
  kind: AttentionEntryKind;
  /** Stable React key — never includes anything that changes on every WS
   *  tick (mirrors nodeRowKey's own "no flashGen" precedent, #879). */
  key: string;
  chainId: number;
  chainLabel: string;
  /** 'critical' | 'warning' — styling hint only; `headline` always spells
   *  out the same distinction in words, so colour is never load-bearing. */
  severity: 'critical' | 'warning';
  /** Glyph-adjacent short label, e.g. "STALLED — XDC Devnet (5151)". */
  headline: string;
  /** Full mechanism sentence — always rendered, never hidden behind a
   *  hover-only title (fixes the H3 pattern this page has twice been
   *  faulted for). */
  detail: string;
}

export interface FleetChainEntry {
  chainId: number;
  chainLabel: string;
  liveness: ChainLiveness;
  livenessReason?: string;
  /** Count of currently-active nodes reporting on this chain right now —
   *  used only for the stalled-chain entry's "N nodes still report it"
   *  clause; never used to re-derive liveness itself. */
  activeNodeCount: number;
  /** Fleet-wide tip-age fetch result (lib/chain-tip-age.ts's own contract),
   *  fetched only for chains Gate 0 already says are stalled (see
   *  components/stats/FleetVerdictPanel.tsx) — `null`/`undefined` before
   *  that fetch resolves or for a non-stalled chain, in which case the
   *  entry falls back to Gate 0's own (coarser) `livenessReason` text
   *  rather than blocking on the fetch. */
  tipAge?: Measured<ChainTipAge> | null;
}

export interface FleetNodeEntry {
  chainId: number;
  chainLabel: string;
  nodeName: string;
  clientType: string | null;
  verdict: NodeVerdict;
}

function describeStalledChain(c: FleetChainEntry): AttentionEntry {
  const nodesPhrase =
    c.activeNodeCount > 0
      ? `${pluralize(c.activeNodeCount, 'node')} still report${c.activeNodeCount === 1 ? 's' : ''} it`
      : 'no nodes currently reporting';

  const ageText = c.tipAge && c.tipAge.measured ? formatDurationHuman(c.tipAge.value.ageMs) : null;
  const detail =
    ageText != null
      ? `STALLED — last block ${ageText} ago. Node lag is not evaluable against a dead tip; ${nodesPhrase}.`
      : `${
          c.livenessReason ??
          'chain tip has not advanced in over an hour — node lag cannot be evaluated against a stalled reference'
        } (exact tip age still loading; ${nodesPhrase}).`;

  return {
    kind: 'chain-stalled',
    key: `chain-${c.chainId}`,
    chainId: c.chainId,
    chainLabel: c.chainLabel,
    severity: 'critical',
    headline: `STALLED — ${c.chainLabel}`,
    detail,
  };
}

/** Picks the single worst-scoring MEASURED component to explain a degraded/
 *  failing verdict with — the same "name a mechanism" convention as every
 *  other reason string in this codebase, not a generic "score below N". */
function componentReason(verdict: Extract<NodeVerdict, { state: 'failing' | 'degraded' }>): string {
  const { lag, coverage, propagation } = verdict.components;
  const candidates = [lag, coverage, propagation].filter(
    (c): c is typeof c & { score: number } => c.score != null
  );
  if (candidates.length === 0) return 'no measured signal was available to explain this verdict';
  const worst = candidates.reduce((a, b) => (a.score <= b.score ? a : b));

  if (worst.key === 'lag') {
    const d = worst.details as LagDetails;
    if (d.behind == null) return 'lag was not measured for this node';
    const blocksText = `${d.behind.toLocaleString()} block${d.behind === 1 ? '' : 's'} behind tip`;
    const timeText =
      d.lagSeconds != null
        ? ` (~${formatDurationHuman(d.lagSeconds * 1000)}${
            d.periodMs != null ? ` at ${(d.periodMs / 1000).toFixed(1)}s/block` : ''
          })`
        : '';
    // #954 R1: this used to unconditionally assert "reporting to ethstats
    // but not importing" for EVERY lag-failing/degraded node — false for
    // any node whose height is still advancing (measured live: several
    // imported 3-24 million blocks in the prior 24h). Name the actual
    // mechanism `evaluateLag`'s advancement classification found, and only
    // fall back to an honest "not measured" when there isn't enough sampled
    // history to classify at all — never the blanket claim.
    if (d.advancement) {
      const nodeRate = Math.round(d.advancement.nodeBlocksPerHour).toLocaleString();
      const chainRate = Math.round(d.advancement.chainBlocksPerHour).toLocaleString();
      if (d.advancement.state === 'frozen') {
        return `${blocksText}${timeText} — frozen: no block-height advancement observed in the sample window`;
      }
      if (d.advancement.state === 'losing-ground') {
        return `${blocksText}${timeText} — importing ~${nodeRate} blocks/h, slower than the chain's own ~${chainRate} blocks/h — falling further behind`;
      }
      // 'syncing' never reaches this function in practice — evaluateNode
      // reroutes a converging node to the 'syncing' terminal state before it
      // can become 'failing'/'degraded' (see stats-underperformance.ts).
      // Kept only for exhaustiveness/defence in depth.
      return `${blocksText}${timeText} — importing ~${nodeRate} blocks/h, at or above the chain's own ~${chainRate} blocks/h — converging`;
    }
    return `${blocksText}${timeText} — reporting to ethstats; block-height advancement over the sample window was not measured`;
  }

  const d = worst.details as BaselineDetails;
  if (worst.key === 'coverage') {
    return d.ratio != null
      ? `reporting only ${Math.round(d.ratio * 100)}% of its own recent block-coverage baseline`
      : 'block coverage is below its own recent baseline';
  }
  // propagation
  return d.ratio != null
    ? `propagation is ${d.ratio.toFixed(1)}x slower than its own recent baseline`
    : 'propagation is slower than its own recent baseline';
}

function describeUnderperformingNode(n: FleetNodeEntry, verdict: Extract<NodeVerdict, { state: 'failing' | 'degraded' }>): AttentionEntry {
  const isFailing = verdict.state === 'failing';
  const reason = componentReason(verdict);
  const clientText = n.clientType ? ` · ${n.clientType}` : '';
  return {
    kind: isFailing ? 'node-failing' : 'node-degraded',
    key: `node-${n.chainId}-${n.nodeName}`,
    chainId: n.chainId,
    chainLabel: n.chainLabel,
    severity: isFailing ? 'critical' : 'warning',
    headline: `${isFailing ? 'FAILING' : 'DEGRADED'} — ${n.nodeName}`,
    detail: `${reason}. ${n.chainLabel}${clientText} · verdict score ${verdict.score}/100.`,
  };
}

/**
 * `active: false` renders as "OFFLINE" per the spec's exact copy row for
 * this state, adapted in one respect: the design's copy assumes a
 * `last heard {t} ago` timestamp, but no per-node last-seen time is on the
 * WS `nodes` payload today (only the derived `active` boolean survives the
 * server-side is_active/stale-node filters — see lib/stats-payload.ts). This
 * function states the actual guarantee the fleet's existing 15-minute
 * stale-node filter (#878/#880) and 5-minute is_active window provide
 * instead of fabricating a precise age it does not have.
 */
function describeOfflineNode(n: FleetNodeEntry): AttentionEntry {
  const clientText = n.clientType ? ` · ${n.clientType}` : '';
  return {
    kind: 'node-offline',
    key: `node-${n.chainId}-${n.nodeName}`,
    chainId: n.chainId,
    chainLabel: n.chainLabel,
    severity: 'critical',
    headline: `OFFLINE — ${n.nodeName}`,
    detail: `Not reporting within the fleet's 5-minute active window (is_active = false) — offline is a measurement, not a grade. ${n.chainLabel}${clientText}.`,
  };
}

const ATTENTION_KIND_RANK: Record<AttentionEntryKind, number> = {
  'chain-stalled': 0,
  'node-failing': 1,
  'node-offline': 2,
  'node-degraded': 3,
};

export function buildAttentionList(
  chains: readonly FleetChainEntry[],
  nodes: readonly FleetNodeEntry[]
): AttentionEntry[] {
  const entries: AttentionEntry[] = [];

  for (const c of chains) {
    if (c.liveness === 'stalled') entries.push(describeStalledChain(c));
  }

  for (const n of nodes) {
    if (n.verdict.state === 'failing' || n.verdict.state === 'degraded') {
      entries.push(describeUnderperformingNode(n, n.verdict));
    } else if (n.verdict.state === 'offline') {
      entries.push(describeOfflineNode(n));
    }
  }

  return entries.sort((a, b) => {
    const rankDiff = ATTENTION_KIND_RANK[a.kind] - ATTENTION_KIND_RANK[b.kind];
    if (rankDiff !== 0) return rankDiff;
    if (a.chainId !== b.chainId) return a.chainId - b.chainId;
    return a.key.localeCompare(b.key);
  });
}

// ---------------------------------------------------------------------------
// Supplementary breakdowns for the "why isn't this all-clear" disclosure —
// a fact absent for a whole scope collapses to one line per distinct cause
// (the design principle "absence is a designed state"), never N per-row
// dashes and never a single opaque "unmeasured" bucket hiding N different
// mechanisms.
// ---------------------------------------------------------------------------

export interface ReasonCount {
  reason: string;
  count: number;
}

/** Groups every `unmeasured` node verdict's own `reason` string and counts
 *  occurrences — so "4 unmeasured" in the verdict sentence can be expanded
 *  into e.g. "3: not enough history to establish a baseline" / "1: chain
 *  tip has not advanced in over an hour" rather than one undifferentiated
 *  word standing in for two entirely different causes. */
export function groupUnmeasuredNodeReasons(nodes: readonly { verdict: NodeVerdict }[]): ReasonCount[] {
  const counts = new Map<string, number>();
  for (const n of nodes) {
    if (n.verdict.state !== 'unmeasured') continue;
    counts.set(n.verdict.reason, (counts.get(n.verdict.reason) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}

/** Chain labels whose Gate 0 liveness has never been wired (`blocksFresh`
 *  absent from that chain's network summary) — distinct from `stalled`;
 *  silence here must never be read as "confirmed live". */
export function notEvaluableChainLabels(chains: readonly FleetChainEntry[]): string[] {
  return chains.filter((c) => c.liveness === 'unknown').map((c) => c.chainLabel);
}
