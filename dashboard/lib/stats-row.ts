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
import { parseClient } from './clients';
import type { AddressSealingState } from './observed-sealing';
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
 * Units are left exactly as the client reported (see schema.sql —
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

// -----------------------------------------------------------------------
// #942 part 1 / #946 — per-node role: sealing validator vs follower, with
// the caveat the epic requires above everything else: chain 747 has 11 live
// nodes but only 4 producers, because several nodes share one validator
// address (shared etherbase — one coinbase covers up to 15 nodes on some
// chains, #935). A node's coinbase matching a known producer address proves
// only that the node is CONFIGURED with a validator's address, never that
// THIS instance is the one sealing.
//
// #946 replaced the ORIGINAL basis for that verdict: #942 part 1 combined
// coinbase membership with `sealingStatus`'s self-reported `mining`
// tri-state, but `mining IS TRUE` measured 0 across the entire fleet
// (mainnet included) — nothing reports itself as sealing over ethstats, so
// `sealing_validator` was unreachable even on chains demonstrably producing
// blocks. Sealing is now derived from OBSERVED block production
// (`skynet.stats_blocks.miner`, via lib/observed-sealing.ts's
// `deriveAddressSealingState`) instead: whether the coinbase's address has
// produced a block within the chain's own expected-turn window, and how
// many live monitored nodes carry that coinbase (never more than one node
// marked `sealing_validator` for a shared address — the exact chain-747
// defect this module's own test file pins down). Self-reported `mining` is
// kept as an auxiliary, explicitly-labelled fact folded into the detail
// copy (the two disagreeing is itself informative) but never drives the
// verdict alone.
//
// Six states, deliberately never collapsed:
// -----------------------------------------------------------------------

export type NodeRole =
  /** Coinbase produced within the expected window AND exactly one live monitored node carries it — the instance IS identifiable. */
  | { state: 'sealing_validator'; lastBlockNumber: number; ageSeconds: number; selfReportedMining: Measured<boolean> }
  /** Coinbase produced within the expected window but N > 1 live monitored nodes carry it — the ADDRESS is sealing, the instance cannot be determined. Never marks all N, never picks one. */
  | { state: 'sealing_ambiguous'; nodeCount: number; lastBlockNumber: number; ageSeconds: number; selfReportedMining: Measured<boolean> }
  /** Coinbase is a real, historical producer, but has not produced within the chain's own expected-turn window — an ordinary "not right now", not evidence of malfunction. */
  | { state: 'validator_not_sealing'; lastBlockNumber: number; ageSeconds: number; windowSeconds: number; toleranceTurns: number; selfReportedMining: Measured<boolean> }
  /** Coinbase IS a known producer, but this chain has no measured sealing-window basis (period and/or observed validator-set size unmeasured) — cannot compute recency at all, so no sealing verdict can be rendered (never "not sealing"). */
  | { state: 'validator_sealing_unmeasured'; reason: string }
  /** Coinbase configured, but that address has never produced a block in the observed window — an ordinary follower. */
  | { state: 'follower' }
  /** No coinbase reported, or the reported coinbase is the zero address — no etherbase configured at all (#935). */
  | { state: 'no_etherbase' };

/** Stated cause for the `follower` state — never bare "not a validator" (the "not available"/"no data" wording this repo has rejected three times). */
export const FOLLOWER_REASON =
  'This node’s configured coinbase has not produced any block observed in the sample window used for this chain — an ordinary follower, not evidence of malfunction.';

/**
 * Classify a node's role by combining #935's observed-producer membership
 * (has this node's coinbase ever produced a block on its chain?) with #946's
 * observed-recency sealing determination (has it produced WITHIN the
 * chain's own expected turn window, and how many monitored nodes share the
 * address?). Never asserts sealing from coinbase membership alone, and
 * never from self-reported `mining` alone — see this module's header
 * comment.
 *
 * `producerAddresses` is unchanged from #942 part 1: the set of lowercased
 * addresses that have EVER produced a block in the chain's observed window.
 * `null`/`undefined` (no observed-producer data for this chain at all) still
 * reads every configured coinbase as `follower` — the honest silent default
 * this module has always used when the route hasn't resolved.
 *
 * `sealing` is the NEW #946 input: `null`/`undefined` when the caller has no
 * per-address recency data for this coinbase (route not yet resolved) —
 * falls back to `follower` for the SAME reason `producerAddresses` does
 * (nothing to measure a verdict from yet, never a fabricated one).
 */
export function deriveNodeRole(
  node: Pick<StatsNode, 'coinbase' | 'mining'>,
  clientLabel: string,
  producerAddresses: ReadonlySet<string> | null | undefined,
  sealing?: AddressSealingState | { state: 'unmeasured'; reason: string } | null
): NodeRole {
  const coinbase = coinbaseDisplay(node);
  if (coinbase.state !== 'configured') return { state: 'no_etherbase' };

  const isProducer = !!producerAddresses?.has(coinbase.address.toLowerCase());
  if (!isProducer) return { state: 'follower' };

  const selfReportedMining = sealingStatus(node);

  if (!sealing) return { state: 'follower' };
  if (sealing.state === 'unmeasured') return { state: 'validator_sealing_unmeasured', reason: sealing.reason };
  if (sealing.state === 'sealing') {
    return {
      state: 'sealing_validator',
      lastBlockNumber: sealing.lastBlockNumber,
      ageSeconds: sealing.ageSeconds,
      selfReportedMining,
    };
  }
  if (sealing.state === 'ambiguous') {
    return {
      state: 'sealing_ambiguous',
      nodeCount: sealing.nodeCount,
      lastBlockNumber: sealing.lastBlockNumber,
      ageSeconds: sealing.ageSeconds,
      selfReportedMining,
    };
  }
  // sealing.state === 'not_sealing'
  return {
    state: 'validator_not_sealing',
    lastBlockNumber: sealing.lastBlockNumber,
    ageSeconds: sealing.ageSeconds,
    windowSeconds: sealing.windowSeconds,
    toleranceTurns: sealing.toleranceTurns,
    selfReportedMining,
  };
}

/** No-coinbase-at-all reason (node.coinbase was null/undefined) — distinct wording from NO_COINBASE_REASON (the reported-0x0 case), but both fold into the same `no_etherbase` NodeRole state per #942's instruction to reuse #935's handling. */
export const NO_ETHERBASE_UNKNOWN_REASON =
  'This node did not report a coinbase field at all — no etherbase is known to be configured on it.';

/** "42s" / "3m 12s" / "5h 4m" — coarse human age, no jsdom/Date.now() dependency (pure formatting of an already-computed ageSeconds). */
function formatAgeSeconds(ageSeconds: number): string {
  const total = Math.max(0, Math.round(ageSeconds));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) {
    const seconds = total % 60;
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
}

/** "self-reports mining: true (agrees)" / "self-reports mining: false — disagrees with the observed verdict" / "does not report a mining/sealing status" — folded into every observed-sealing state's detail copy so a disagreement between self-report and observation is visible, per #946's instruction, without promoting self-report to a verdict of its own. */
function selfReportNote(selfReportedMining: Measured<boolean>, observedSealing: boolean): string {
  if (!selfReportedMining.measured) {
    return 'This node does not report a mining/sealing status at all — not every client reports this field.';
  }
  const agrees = selfReportedMining.value === observedSealing;
  return agrees
    ? `This node's self-reported mining: ${selfReportedMining.value} agrees with the observed verdict.`
    : `This node's self-reported mining: ${selfReportedMining.value} DISAGREES with the observed verdict — the two disagreeing is itself informative (self-report is never used to override observed block production).`;
}

/**
 * Human-facing copy for every NodeRole state (#942 part 1, revised #946) —
 * one place so the compact Flags-column badge and the full expansion-row
 * explanation never drift into two different wordings for the same state.
 * `badge` is short (fits an inline chip); `detail` is the full honest
 * explanation (reachable via `<details>`, never `title=` alone — #941's
 * convention).
 */
export function nodeRoleCopy(role: NodeRole, coinbase: CoinbaseDisplay): { badge: string; detail: string } {
  switch (role.state) {
    case 'sealing_validator':
      return {
        badge: 'Validator (sealing)',
        detail: `This node's configured coinbase produced block ${role.lastBlockNumber.toLocaleString('en-US')} ${formatAgeSeconds(
          role.ageSeconds
        )} ago — within this chain's expected sealing window — and exactly one live monitored node carries this coinbase, so this instance IS the one sealing right now (derived from observed block production, not self-reported mining). ${selfReportNote(role.selfReportedMining, true)}`,
      };
    case 'sealing_ambiguous':
      return {
        badge: `Validator (sealing — ${role.nodeCount} nodes carry this address)`,
        detail: `This address produced block ${role.lastBlockNumber.toLocaleString('en-US')} ${formatAgeSeconds(
          role.ageSeconds
        )} ago — within this chain's expected sealing window — so it IS sealing, but ${role.nodeCount} live monitored nodes share this exact coinbase, so which instance is the one sealing cannot be determined. None of the ${role.nodeCount} is marked as sealing individually. ${selfReportNote(role.selfReportedMining, true)}`,
      };
    case 'validator_not_sealing':
      return {
        badge: 'Validator address (not sealing)',
        detail: `This node's configured coinbase is a known validator address (it produced block ${role.lastBlockNumber.toLocaleString(
          'en-US'
        )}, ${formatAgeSeconds(role.ageSeconds)} ago) but has not produced within this chain's expected sealing window: ${formatAgeSeconds(
          role.windowSeconds
        )} (tolerating up to ${role.toleranceTurns - 1} missed turns before this reads as "not sealing" — see “why?” on the Validator rotation panel for how that tolerance was derived). Not evidence of malfunction — this may simply not be this validator's current turn, or it may share a validator address with another instance (#935: one coinbase can cover up to 15 nodes on some chains). ${selfReportNote(role.selfReportedMining, false)}`,
      };
    case 'validator_sealing_unmeasured':
      return {
        badge: 'Validator address (sealing unmeasured)',
        detail: `This node's configured coinbase is a known validator address, but this chain has no measured basis (block period and/or observed validator-set size) to derive an expected sealing window from: ${role.reason} No sealing verdict of any kind can be rendered for this chain — deliberately not defaulted to any confident reading, positive or negative.`,
      };
    case 'follower':
      return { badge: 'Follower', detail: FOLLOWER_REASON };
    case 'no_etherbase':
      return {
        badge: 'No etherbase configured',
        detail: coinbase.state === 'not_configured' ? NO_COINBASE_REASON : NO_ETHERBASE_UNKNOWN_REASON,
      };
    default: {
      const _exhaustive: never = role;
      return _exhaustive;
    }
  }
}

// -----------------------------------------------------------------------
// Sync info label (#1851 — ethstats syncMode/gcMode/stateScheme fields).
// -----------------------------------------------------------------------

/**
 * Format the three sync-info fields into a compact label for the Sync column.
 *
 * Rules:
 *   - gcMode "full" is the default and adds no information; omit it.
 *   - Parts are joined with " · ".
 *   - Returns null when none of the three fields is present (old client).
 *
 * Examples:
 *   snap · path
 *   full · archive · hash
 *   fast · path
 */
export function syncInfoLabel(
  node: Pick<{ syncMode?: string | null; gcMode?: string | null; stateScheme?: string | null }, 'syncMode' | 'gcMode' | 'stateScheme'>
): string | null {
  const parts: string[] = [];
  if (node.syncMode) parts.push(node.syncMode);
  if (node.gcMode && node.gcMode !== 'full') parts.push(node.gcMode);
  if (node.stateScheme) parts.push(node.stateScheme);
  return parts.length > 0 ? parts.join(' · ') : null;
}

/** Title attribute for the Sync column cell. */
export function syncInfoTitle(
  node: Pick<{ syncMode?: string | null; gcMode?: string | null; stateScheme?: string | null }, 'syncMode' | 'gcMode' | 'stateScheme'>
): string {
  const parts: string[] = [];
  if (node.syncMode) parts.push(`sync mode: ${node.syncMode}`);
  if (node.gcMode) parts.push(`gc mode: ${node.gcMode}`);
  if (node.stateScheme) parts.push(`state scheme: ${node.stateScheme}`);
  return parts.length > 0 ? parts.join(' · ') : 'Sync info not reported by this node — old client';
}

/**
 * Sync flags for the "Sync type" label. Prefers what the node reported over
 * ethstats (syncMode/gcMode/stateScheme); per field, falls back to tokens in the
 * ethstats NAME (`...-sync-snap`, `-archive`, `-path`, `-hash`, `-snap`, ...).
 * ponytail: token match on name; a name that coincidentally contains one is
 * mislabelled — reported values always win.
 */
export function syncFlagsOf(node: {
  name?: string | null;
  syncMode?: string | null;
  gcMode?: string | null;
  stateScheme?: string | null;
}): { syncMode: string | null; gcMode: string | null; stateScheme: string | null } {
  const tokens = new Set((node.name ?? '').toLowerCase().split(/[^a-z0-9]+/));
  const pick = (reported: string | null | undefined, opts: string[]) =>
    reported || opts.find((o) => tokens.has(o)) || null;
  const gcMode = pick(node.gcMode, ['archive']);
  return {
    syncMode: pick(node.syncMode, ['snap', 'fast', 'full']),
    gcMode,
    stateScheme: pick(node.stateScheme, ['path', 'hash']),
  };
}

/** Chaindata size: ethstats/heartbeat-reported when fresh, else SSH-measured datadir. */
export function chaindataSize(
  node: {
    dbChaindataSize?: number | null;
    lastHeartbeat?: string | null;
    datadirBytes?: number | null;
    datadirMeasuredAt?: string | null;
  },
  nowMs: number | null | undefined,
  freshMs = 15 * 60_000
): { bytes: number; source: 'reported' | 'measured'; at: string | null } | null {
  const hb = node.lastHeartbeat ? Date.parse(node.lastHeartbeat) : NaN;
  if (node.dbChaindataSize != null && node.dbChaindataSize > 0 && nowMs != null && nowMs - hb <= freshMs)
    return { bytes: node.dbChaindataSize, source: 'reported', at: node.lastHeartbeat ?? null };
  if (node.datadirBytes != null)
    return { bytes: node.datadirBytes, source: 'measured', at: node.datadirMeasuredAt ?? null };
  return null;
}

/** Block cell text: the head, or sync progress ("syncing 42% → 522,900") when a syncing node has no head. */
export function blockCellText(node: {
  blockNumber?: number | null;
  syncing?: boolean;
  syncPercent?: number | null;
  syncTargetBlock?: number | null;
}): string {
  if (node.blockNumber != null) return node.blockNumber.toLocaleString();
  if (!node.syncing) return '—';
  const pct = node.syncPercent != null ? ` ${Math.round(node.syncPercent)}%` : '';
  const tgt = node.syncTargetBlock ? ` → ${node.syncTargetBlock.toLocaleString()}` : '';
  return `syncing${pct}${tgt}`;
}

// --- Client × Sync matrix (single-chain Clients view) --------------------
//
// Groups a chain's nodes into a client (rows) × sync-combo (columns) grid, each
// cell carrying node count + summed chaindata size. Reuses parseClient (client
// identity), syncFlagsOf/syncInfoLabel (the exact "snap · path" sync label the
// node table shows) and chaindataSize (reported-when-fresh else measured) — no
// second rule. `sized < count` in a cell means some nodes have no known size,
// which the renderer shows as a "≥" prefix (an honest minimum, never a guess);
// `sized === 0` renders as "—". The `unreported` column holds nodes that never
// reported sync flags and is always sorted last.

/** A node's fields this matrix needs — a structural subset of StatsNode, so it
 *  is directly testable with plain objects. */
export interface SyncMatrixNode {
  name?: string | null;
  clientType?: string | null;
  clientVersion?: string | null;
  syncMode?: string | null;
  gcMode?: string | null;
  stateScheme?: string | null;
  dbChaindataSize?: number | null;
  lastHeartbeat?: string | null;
  datadirBytes?: number | null;
  datadirMeasuredAt?: string | null;
}

export interface SyncMatrixCell {
  /** Nodes in this (client, sync) group, sorted by size desc then name. */
  members: { name: string; bytes: number | null }[];
  count: number;
  /** Sum of KNOWN chaindata sizes (bytes). */
  bytes: number;
  /** How many of `count` had a known size. `sized < count` ⇒ show "≥". */
  sized: number;
}

export interface SyncMatrixColumn {
  /** `syncInfoLabel` string, or 'unreported'. */
  key: string;
  /** Header text: the sync label, or 'Unreported'. */
  label: string;
  unreported: boolean;
  /** The sync flags this column represents (all null for the 'unreported' column). */
  flags: { syncMode: string | null; gcMode: string | null; stateScheme: string | null };
}

export interface SyncMatrixRow {
  key: string;
  name: string;
  /** One cell per column, in `columns` order. */
  cells: SyncMatrixCell[];
  /** Row ('All') total across this client's cells. */
  total: SyncMatrixCell;
}

export interface ClientSyncMatrix {
  columns: SyncMatrixColumn[];
  rows: SyncMatrixRow[];
  /** 'All' row: per-column totals + grand total. */
  footer: { cells: SyncMatrixCell[]; total: SyncMatrixCell };
}

function emptySyncCell(): SyncMatrixCell {
  return { members: [], count: 0, bytes: 0, sized: 0 };
}
function addSyncMember(cell: SyncMatrixCell, name: string, bytes: number | null): void {
  cell.members.push({ name, bytes });
  cell.count += 1;
  if (bytes != null) {
    cell.bytes += bytes;
    cell.sized += 1;
  }
}
function finalizeSyncCell(cell: SyncMatrixCell): SyncMatrixCell {
  cell.members.sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1) || a.name.localeCompare(b.name));
  return cell;
}

export function buildClientSyncMatrix(
  nodes: readonly SyncMatrixNode[],
  nowMs: number | null | undefined,
): ClientSyncMatrix {
  const colLabel = new Map<string, string>();
  const colFlags = new Map<string, { syncMode: string | null; gcMode: string | null; stateScheme: string | null }>();
  const clientName = new Map<string, string>();
  const clientCount = new Map<string, number>();
  const cellMap = new Map<string, SyncMatrixCell>(); // `${clientKey}\u0000${colKey}`

  for (const n of nodes) {
    const pc = parseClient(n.clientType ?? null, n.clientVersion ?? null);
    const flags = syncFlagsOf(n);
    const label = syncInfoLabel(flags);
    const colKey = label ?? 'unreported';
    if (!colLabel.has(colKey)) {
      colLabel.set(colKey, label ?? 'Unreported');
      colFlags.set(colKey, flags);
    }
    clientName.set(pc.key, pc.name);
    clientCount.set(pc.key, (clientCount.get(pc.key) ?? 0) + 1);
    const cd = chaindataSize(n, nowMs);
    const mk = `${pc.key}\u0000${colKey}`;
    let cell = cellMap.get(mk);
    if (!cell) {
      cell = emptySyncCell();
      cellMap.set(mk, cell);
    }
    addSyncMember(cell, n.name ?? '—', cd ? cd.bytes : null);
  }

  // Canonical column order: snap < fast < full, pruned < archive, path < hash;
  // 'unreported' always last so the real combos read left→right.
  const rank = (k: string): number => {
    const f = colFlags.get(k)!;
    const sm = ({ snap: 0, fast: 1, full: 2 } as Record<string, number>)[f.syncMode ?? ''] ?? 3;
    const gc = f.gcMode === 'archive' ? 1 : 0;
    const ss = ({ path: 0, hash: 1 } as Record<string, number>)[f.stateScheme ?? ''] ?? 2;
    return sm * 100 + gc * 10 + ss;
  };
  const columnKeys = Array.from(colLabel.keys()).sort((a, b) => {
    if (a === 'unreported') return 1;
    if (b === 'unreported') return -1;
    return rank(a) - rank(b);
  });
  const columns: SyncMatrixColumn[] = columnKeys.map((k) => ({
    key: k,
    label: colLabel.get(k)!,
    unreported: k === 'unreported',
    flags: colFlags.get(k)!,
  }));

  // Rows: clients by node count desc, then name.
  const clientKeys = Array.from(clientName.keys()).sort((a, b) => {
    const ca = clientCount.get(a) ?? 0;
    const cb = clientCount.get(b) ?? 0;
    if (cb !== ca) return cb - ca;
    return clientName.get(a)!.localeCompare(clientName.get(b)!);
  });

  const footerCells = columns.map(() => emptySyncCell());
  const footerTotal = emptySyncCell();

  const rows: SyncMatrixRow[] = clientKeys.map((ck) => {
    const rowTotal = emptySyncCell();
    const cells = columns.map((col, ci) => {
      const cell = cellMap.get(`${ck}\u0000${col.key}`) ?? emptySyncCell();
      for (const m of cell.members) {
        addSyncMember(rowTotal, m.name, m.bytes);
        addSyncMember(footerCells[ci]!, m.name, m.bytes);
        addSyncMember(footerTotal, m.name, m.bytes);
      }
      return finalizeSyncCell(cell);
    });
    return { key: ck, name: clientName.get(ck)!, cells, total: finalizeSyncCell(rowTotal) };
  });

  return {
    columns,
    rows,
    footer: { cells: footerCells.map(finalizeSyncCell), total: finalizeSyncCell(footerTotal) },
  };
}
