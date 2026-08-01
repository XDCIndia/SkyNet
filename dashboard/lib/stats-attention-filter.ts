/**
 * 'all'-mode exceptions-first row filter for StatsNodeTable — #925 step 4.
 *
 * Pure filtering layer: turns the full node census plus each row's already-
 * resolved `NodeVerdict` (lib/stats-underperformance.ts, via
 * `resolveNodeVerdict` in components/stats/StatsNodeTable.tsx) into the
 * subset that needs a human's attention — failing, degraded, offline, or
 * unmeasured WITH a reason — while positively-confirmed-healthy ('at-head')
 * nodes are counted, never listed. This module decides only WHICH rows reach
 * StatsNodeTable's existing render pipeline; #872's pagination split,
 * #879's flash-key discipline and #768's page-size slicing are untouched —
 * they simply operate on a shorter (or, with "show all nodes", full-length)
 * array, the same way they already tolerate the row count changing on every
 * ~10s WS push.
 *
 * ── Why "unmeasured" is IN the list, not counted like "healthy" ─────────
 * lib/fleet-verdict.ts's fleet-wide `buildAttentionList` deliberately omits
 * `unmeasured` nodes from its list (they are counted in the one-sentence
 * verdict instead, per that module's own comment) because a fleet-wide list
 * enumerating every unmeasured node could itself explode to dozens of rows.
 * This module has the opposite job: it IS the drill-down the fleet verdict
 * points to, so an unmeasured node's specific reason (already rendered by
 * `UnderperformanceFlag`, see StatsNodeTable.tsx) belongs in the list a
 * viewer scans for exceptions — hiding it here would be exactly the "healthy
 * nodes are counted, not listed" convention applied to a row that was never
 * confirmed healthy.
 *
 * ── Why an empty result needs its own contract ──────────────────────────
 * A node's verdict is `null` — not a member of the `NodeVerdict` union at
 * all — when `resolveNodeVerdict` finds no `chainVerdictContext` entry for
 * that node's chain (StatsPageContent.tsx builds one entry per chain id it
 * knows about, once its own `now` state is set; before that render, or for a
 * caller that never wires the context at all, every row's verdict is `null`
 * — see resolveNodeVerdict's own doc comment: "null means nothing was asked
 * to be measured", not "this node passed"). Nothing in that state was
 * measured healthy; it was not measured at all. A naive
 * `attentionNodes.length === 0 ? 'all clear' : ...` would print the all-clear
 * banner while not one node had actually been evaluated — the same
 * absence-rendered-as-health defect class lib/data-state.ts's own header
 * describes nine production incidents tracing to (the `/alerts` page that
 * rendered "All clear" before its first fetch resolved). This module
 * therefore reuses lib/data-state.ts's `DataState` (loading / unmeasured+
 * reason / empty / ready) rather than inventing a fourth ad hoc shape, per
 * the "no third pattern" convention:
 *   - `loading`    — no nodes passed in at all (nothing to evaluate yet).
 *   - `unmeasured` — nodes exist, none confirmed at-head, and at least one
 *                    has NO verdict at all (dormant) — "we do not know",
 *                    reason names the mechanism, never "not available".
 *   - `empty`      — nodes exist and every one positively resolved to
 *                    'at-head' — an EARNED all-clear, never a rounded-up one.
 *   - `ready`      — at least one row needs attention; the table renders it.
 *     (never returned for the "nothing to show" case — matches DataState's
 *     convention that only `ready` unlocks real content.)
 */

import type { StatsNode } from './hooks/useWebSocket';
import type { NodeVerdict } from './stats-underperformance';
import { LOADING_STATE, EMPTY_STATE, READY_STATE, unmeasuredState, type DataState } from './data-state';

export type NodeVerdictLookup = (node: StatsNode) => NodeVerdict | null;

export interface AttentionFilterResult {
  /** Rows to render when exceptions-first is active: every node whose
   *  verdict is 'failing' | 'degraded' | 'offline' | 'unmeasured'. Carries no
   *  ordering of its own — the caller's existing block-number sort/grouping
   *  runs on this array exactly as it does on the unfiltered one. */
  attentionNodes: StatsNode[];
  /** Positively confirmed 'at-head' — counted, never listed. */
  healthyCount: number;
  /** #954 R1 — behind but converging at or above the chain's own measured
   *  rate: counted, never listed (not an incident — see NodeVerdict's own
   *  doc comment) and never folded into `healthyCount` (not yet at head). */
  syncingCount: number;
  /** No verdict at all: `resolveNodeVerdict` returned `null` (chain
   *  verdict context not wired for this node's chain, or the node reported
   *  no chain id). Distinct from an 'unmeasured' NodeVerdict, which DOES
   *  carry a reason and DOES appear in `attentionNodes` — a dormant node is
   *  never counted as healthy, but it is also not (yet) a stated exception. */
  dormantCount: number;
  totalCount: number;
}

/**
 * Splits `nodes` into the attention set vs. counted-only healthy/dormant
 * buckets. `getVerdict` is supplied by the caller (StatsNodeTable already
 * computes `resolveNodeVerdict(node, nodeRowKey(node), chainVerdictContext,
 * nodeBaselines)` per row for the Flags column — this reuses that same
 * function rather than re-deriving verdicts a second way).
 */
export function filterNodesNeedingAttention(
  nodes: readonly StatsNode[],
  getVerdict: NodeVerdictLookup
): AttentionFilterResult {
  const attentionNodes: StatsNode[] = [];
  let healthyCount = 0;
  let syncingCount = 0;
  let dormantCount = 0;

  for (const node of nodes) {
    const verdict = getVerdict(node);
    if (verdict == null) {
      dormantCount++;
      continue;
    }
    if (verdict.state === 'at-head') {
      healthyCount++;
      continue;
    }
    // #954 R1 — a converging node is not an incident: counted separately,
    // never listed as an exception and never folded into `healthyCount`
    // (it genuinely is not at head yet).
    if (verdict.state === 'syncing') {
      syncingCount++;
      continue;
    }
    // failing | degraded | offline | unmeasured — all four need attention;
    // 'unmeasured' still carries a reason (the NodeVerdict union guarantees
    // it) and is rendered like any other exception row, never hidden the way
    // a dormant (verdict-less) node is.
    attentionNodes.push(node);
  }

  return { attentionNodes, healthyCount, syncingCount, dormantCount, totalCount: nodes.length };
}

/**
 * Names the actual cause for a dormant (verdict-less) node — never a bare
 * "not available"/"no data" (that wording has been rejected in review three
 * times; see the epic's own conventions). Mirrors resolveNodeVerdict's own
 * two null-producing branches so the two causes stay in sync by
 * construction rather than by a second hand-copied condition.
 */
export function dormantNodeReason(node: Pick<StatsNode, 'chainId'>): string {
  if (node.chainId == null) {
    return 'the node reported no chain id, so it cannot be matched to a chain verdict context';
  }
  return `chain ${node.chainId}'s verdict context has not been computed yet — chainVerdictContext has no entry for this chain`;
}

export interface DormantReasonCount {
  reason: string;
  count: number;
}

/**
 * Groups dormant nodes' reasons the same way lib/fleet-verdict.ts's
 * `groupUnmeasuredNodeReasons` groups real `unmeasured` verdicts — one line
 * per distinct mechanism, never one undifferentiated "unmeasured" bucket
 * standing in for two different causes.
 */
export function groupDormantReasons(
  nodes: readonly StatsNode[],
  getVerdict: NodeVerdictLookup
): DormantReasonCount[] {
  const counts = new Map<string, number>();
  for (const node of nodes) {
    if (getVerdict(node) != null) continue;
    const reason = dormantNodeReason(node);
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}

/**
 * The three (four, counting `ready`) states an exceptions-first empty view
 * must distinguish — see the file header. Pure function of the already-
 * computed counts, so it costs no second traversal of `nodes`.
 *
 * `result.attentionNodes.length > 0` always answers `ready` regardless of
 * `dormantCount`/`healthyCount` — some nodes needing attention is real
 * content to show, independent of whether OTHER nodes on the page are also
 * dormant. The all-clear/not-evaluable distinction only matters once the
 * list itself is empty.
 */
export function attentionListDataState(result: AttentionFilterResult): DataState {
  if (result.totalCount === 0) return LOADING_STATE;
  if (result.attentionNodes.length > 0) return READY_STATE;

  // attentionNodes is empty: either a genuine all-clear (every node
  // positively resolved 'at-head') or the dangerous "nothing was measured"
  // case, which must never print the same banner as an earned all-clear.
  if (result.dormantCount > 0) {
    return unmeasuredState(
      `${result.dormantCount} of ${result.totalCount} node${result.totalCount === 1 ? '' : 's'} ` +
        'have no verdict yet — chain verdict context has not been computed for them.'
    );
  }
  return EMPTY_STATE;
}
