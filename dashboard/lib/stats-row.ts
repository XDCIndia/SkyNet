/**
 * Pure helpers backing the /stats node table's phase-1 revamp (#912, #913).
 *
 * This project's vitest runs in 'node' (no jsdom), so anything with real
 * logic is expressed as a pure, directly-testable function here rather than
 * inline in the component — same precedent as `paginateNodes`,
 * `nodeRowKey`, `deriveListDataState`, `computeClientCoverage`.
 *
 * Per #912's explicit instruction, the "is this measured" question reuses
 * lib/measured-contract.ts's `Measured<T>` rather than inventing a third
 * ad hoc pattern for "value, or absent-with-a-reason".
 */

import { measuredValue, unmeasured, type Measured } from './measured-contract';
import { isZeroAddress } from './xdpos-panel';
import type { StatsNode, StatsRecentBlock } from './hooks/useWebSocket';

// -----------------------------------------------------------------------
// #912 — sealing status (replaces the bare `node.mining ? 'Miner' :
// 'Follower'` ternary that rendered NULL as a confident "Follower").
// -----------------------------------------------------------------------

/**
 * Three states, never two: sealing / not sealing / unknown-with-a-reason.
 *
 * `node.mining` is `boolean | null` on the wire (lib/stats-payload.ts
 * preserves the DB's nullable column all the way through instead of
 * collapsing NULL to `false`). This function is the single place that
 * turns that nullable boolean into a `Measured<boolean>`:
 *   - `measured: true, value: true`  -> currently sealing
 *   - `measured: true, value: false` -> a real "not sealing" report
 *   - `measured: false, reason: …`   -> the node never reported mining
 *     status at all; rendering this as "not sealing" would be exactly the
 *     #912 defect (absent data rendered as a confident verdict).
 *
 * Also note: even where `mining` genuinely is `true`/`false`, XDPoS block
 * production rotates through the masternode set by epoch/round — a node
 * currently not sealing is not durably a "Follower" the way PoW's
 * miner/non-miner split implies. That relabelling happens at the render
 * layer (StatsNodeTable); this function only resolves the raw tri-state.
 */
export function sealingStatus(node: Pick<StatsNode, 'mining'>): Measured<boolean> {
  if (node.mining === null || node.mining === undefined) {
    return unmeasured<boolean>('node did not report a mining/sealing status');
  }
  return measuredValue(node.mining);
}

// -----------------------------------------------------------------------
// De-duplication (#913 phase 1 deliverable 2) — committed lag.
// -----------------------------------------------------------------------

/**
 * How many blocks ahead of its own last-*committed* (finalized) block a
 * node's self-reported tip is. `null` whenever either side of the
 * subtraction is unavailable — never a fabricated 0, which would read as
 * "fully committed" for a node that simply never reports `lastCommitted`.
 *
 * Clamped at 0: a node's own bookkeeping could in principle report a
 * committed number momentarily ahead of blockNumber (e.g. two fields
 * refreshed a beat apart) — that is a reporting artifact, not a negative
 * lag, so it renders as "caught up" (0) rather than a confusing negative.
 */
export function committedLag(
  node: Pick<StatsNode, 'blockNumber' | 'lastCommitted'>
): number | null {
  if (node.blockNumber == null) return null;
  if (!node.lastCommitted || node.lastCommitted.number == null) return null;
  return Math.max(0, node.blockNumber - node.lastCommitted.number);
}

// -----------------------------------------------------------------------
// Coinbase — "configured coinbase" with a shared-by-N count (#913 phase 1
// deliverables 2 + 3). Coinbase is a shared etherbase (measured: one
// address covers 8 of 11 nodes on chain 20931), so it cannot identify a
// validator — presenting the share count is what makes that honest instead
// of implying identity.
// -----------------------------------------------------------------------

/**
 * Count how many of `nodes` share each non-null, non-zero-address coinbase
 * value. Scope this to nodes already known to be on the same chain (callers
 * pass one chain's node list) — a coinbase collision across two unrelated
 * chains is meaningless and would overstate the share count.
 *
 * `0x0000…0000` is excluded (#935): it means "no etherbase configured", not a
 * shared address, so "7 nodes share the absence of a coinbase" must never be
 * counted or rendered as a `×N` correlation group.
 */
export function coinbaseShareCounts(
  nodes: ReadonlyArray<Pick<StatsNode, 'coinbase'>>
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const n of nodes) {
    if (!n.coinbase || isZeroAddress(n.coinbase)) continue;
    counts.set(n.coinbase, (counts.get(n.coinbase) ?? 0) + 1);
  }
  return counts;
}

/**
 * Per-chain coinbase share counts, lower-cased for case-insensitive matching
 * (#916 Recent Blocks Producer-column correlation chip). Reuses
 * `coinbaseShareCounts` per chain rather than duplicating its logic — see
 * that function's doc comment for why a chain-scoped count is required (a
 * cross-chain coinbase collision is meaningless).
 *
 * Nodes are grouped by `groupNodesByChain` first, so this is safe to call
 * with the full, un-filtered `nodes.nodes` list from the WS payload (already
 * stale-filtered server-side — see StatsRecentBlock's `Producer` column
 * rationale in the design doc for why "recently-reporting monitored node"
 * is exactly what this counts).
 */
export function coinbaseShareCountsByChain(
  nodes: ReadonlyArray<Pick<StatsNode, 'coinbase' | 'chainId'>>
): Record<number, Record<string, number>> {
  const out: Record<number, Record<string, number>> = {};
  for (const group of groupNodesByChain(nodes)) {
    if (group.chainId == null) continue;
    const counts = coinbaseShareCounts(group.nodes);
    const lower: Record<string, number> = {};
    for (const [addr, count] of counts) lower[addr.toLowerCase()] = count;
    out[group.chainId] = lower;
  }
  return out;
}

// -----------------------------------------------------------------------
// De-duplication (#913 phase 1 deliverable 2) — chain grouping + the
// chain-header-band facts (chainId is implicit in the group; gas price
// median and country-when-uniform are computed here).
// -----------------------------------------------------------------------

export interface ChainGroup<T> {
  chainId: number | null;
  nodes: T[];
}

/**
 * Group a node list by chainId, preserving each node's relative order and
 * ordering the groups themselves by first appearance in `nodes`.
 *
 * Deliberately a full group-by (a Map keyed on chainId), not a
 * "consecutive run" grouping: in 'all' mode the incoming list is globally
 * sorted by blockNumber descending across every chain, so two nodes on the
 * same chain are not generally adjacent (chain A/B/A interleaving is the
 * normal case). A consecutive-run grouper would render the same chain's
 * header band twice whenever another chain's node landed in between by
 * block height. Grouping by chainId directly guarantees exactly one header
 * band per chain actually present in the list.
 */
export function groupNodesByChain<T extends { chainId: number | null }>(
  nodes: readonly T[]
): ChainGroup<T>[] {
  const order: Array<number | null> = [];
  const byChain = new Map<number | null, T[]>();
  for (const n of nodes) {
    if (!byChain.has(n.chainId)) {
      byChain.set(n.chainId, []);
      order.push(n.chainId);
    }
    byChain.get(n.chainId)!.push(n);
  }
  return order.map((chainId) => ({ chainId, nodes: byChain.get(chainId)! }));
}

/** Sort ascending, ignoring NaN-producing inputs (defensive only). */
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Median gas price across a chain's nodes — a chain-level summary fact
 * standing in for a per-node column, per #913's relocation strategy ("the
 * row carries chain-level facts, so the fix is relocation, not deletion").
 * Nodes with no reported gas price are excluded from the calculation
 * (never counted as 0); `unmeasured` only when NONE of the nodes reported
 * one at all.
 *
 * Units are left exactly as the client reported (see schema-skynet.sql —
 * BIGINT, no documented unit). Production values observed across clients on
 * the same chain range from 0 to 1,000,000 with no consistent wei/Gwei
 * scale, so converting would be a guess dressed up as a conversion; the
 * render layer must label this as the raw reported value, not "Gwei".
 */
export function medianGasPrice(
  nodes: ReadonlyArray<Pick<StatsNode, 'gasPrice'>>
): Measured<number> {
  const values = nodes.map((n) => n.gasPrice).filter((v): v is number => v != null);
  if (values.length === 0) {
    return unmeasured<number>('no node on this chain reported a gas price');
  }
  return measuredValue(median(values));
}

/**
 * The chain's country, only when every node that reports one agrees.
 * Nodes with no location are ignored (not treated as disagreement); zero
 * reporting nodes or two-or-more distinct countries both resolve to
 * `unmeasured` — the header band states "no single answer" once, rather
 * than fabricating a "mixed" value or silently picking one.
 */
export function uniformCountry(
  nodes: ReadonlyArray<Pick<StatsNode, 'country'>>
): Measured<string> {
  const distinct = new Set(nodes.map((n) => n.country).filter((c): c is string => c != null));
  if (distinct.size === 0) {
    return unmeasured<string>('no node on this chain reports a location');
  }
  if (distinct.size > 1) {
    return unmeasured<string>('nodes on this chain report different countries');
  }
  return measuredValue([...distinct][0]!);
}

// -----------------------------------------------------------------------
// De-duplication (#913 phase 1 deliverable 4) — latest block producer.
//
// Sourced from the WS `blocks` channel's per-chain `recent` ticker
// (StatsRecentBlock[], newest first — see ws-server.ts buildBlocksMessageData),
// NOT from v_stats_network.top_miners (a trailing-window top-5-by-count
// ranking) and NOT from best_block_hash (a node-reported max height, no
// miner attached). "Latest" means the single most recent guarded block this
// session has actually observed for that chain.
// -----------------------------------------------------------------------

/** Per-chain latest observed block producer address, or null when the
 *  `blocks` channel has no recent-blocks entry for that chain yet. */
export function latestProducerByChain(
  recent: Record<string, StatsRecentBlock[]> | null | undefined
): Record<number, string | null> {
  const out: Record<number, string | null> = {};
  if (!recent) return out;
  for (const [key, blocks] of Object.entries(recent)) {
    const chainId = Number(key);
    if (!Number.isFinite(chainId)) continue;
    out[chainId] = blocks[0]?.miner ?? null;
  }
  return out;
}

/**
 * Whether this node's configured coinbase matches the chain's latest
 * observed block producer. Both sides must be non-null — a null coinbase
 * or a chain with no observed producer yet must never "match" by falling
 * through an `== null` comparison. Because coinbase is a shared etherbase
 * (see coinbaseShareCounts' doc comment), a match here means "consistent
 * with having produced it", never "uniquely identified as the producer" —
 * the render layer's label must preserve that distinction (never "current
 * validator" — see #912/#913).
 */
export function matchesLatestProducer(
  node: Pick<StatsNode, 'coinbase'>,
  latestProducer: string | null | undefined
): boolean {
  if (!node.coinbase || !latestProducer) return false;
  // #935: a zero-address coinbase means "no etherbase configured" — it must
  // never read as "matches the latest producer" even in the (unobserved in
  // practice) case where a stale/malformed `latestProducer` were also 0x0.
  if (isZeroAddress(node.coinbase) || isZeroAddress(latestProducer)) return false;
  return node.coinbase.toLowerCase() === latestProducer.toLowerCase();
}

// -----------------------------------------------------------------------
// #935 — "no coinbase configured". `0x0000…0000` on the wire means the node
// has not set an etherbase, an ordinary state for a non-sealing follower —
// it is not a real address and must never be rendered or counted as one
// (see coinbaseShareCounts above for the correlation-count side of this).
// -----------------------------------------------------------------------

export type CoinbaseDisplay =
  | { state: 'configured'; address: string }
  | { state: 'not_configured' }
  | { state: 'unknown' };

/** Stated cause shown alongside the "No coinbase configured" render — never
 *  bare "not available"/"no data" wording (rejected in review three times). */
export const NO_COINBASE_REASON =
  'This node reported 0x0000…0000 as its coinbase — no etherbase is configured on it. Ordinary for a non-sealing follower; not a real address and not evidence of shared configuration.';

/**
 * Resolve a node's coinbase into exactly one of three states:
 *   - `configured`     — a real, non-zero address was reported.
 *   - `not_configured` — the node reported the zero address (#935: means "no
 *     etherbase set", never rendered as an address or a blank cell).
 *   - `unknown`        — the node reported no coinbase field at all
 *     (null/undefined); unchanged rendering from before this change.
 */
export function coinbaseDisplay(node: Pick<StatsNode, 'coinbase'>): CoinbaseDisplay {
  if (!node.coinbase) return { state: 'unknown' };
  if (isZeroAddress(node.coinbase)) return { state: 'not_configured' };
  return { state: 'configured', address: node.coinbase };
}
