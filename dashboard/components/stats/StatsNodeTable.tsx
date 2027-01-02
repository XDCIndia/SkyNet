'use client';

import { compactNodeName } from '@/lib/node-display-name';
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  X,
  HelpCircle,
  Copy,
  ExternalLink,
  Pin,
  ArrowUp,
  ArrowDown,
  Columns3,
  Search,
} from 'lucide-react';
import { useNodeTablePrefs } from './useNodeTablePrefs';
import { AT_TIP_LAG, HIDEABLE_COLUMNS, sortWithPins, type NodeSortKey } from '@/lib/node-table-prefs';
import type { StatsNode, StatsRecentBlock } from '@/lib/hooks/useWebSocket';
import { parseClient, parseClientBuild } from '@/lib/clients';
import { diffChangedNodeKeys, nodeRowKey } from '@/lib/stats-freshness';
import { getChainConfig, listChains } from '@/lib/chains';
import { deriveNodeSource, nodeSourceInfo } from '@/lib/node-source';
import { copyToClipboard } from '@/lib/ui-utils';
import { filterNodeRows, syncModesOf, type NodeQuickFilter } from '@/lib/node-table-filter';
import { formatBytes } from '@/lib/formatters';
import {
  sealingStatus,
  committedLag,
  coinbaseShareCounts,
  coinbaseShareCountsByChain,
  groupNodesByChain,
  medianGasPrice,
  uniformCountry,
  matchesLatestProducer,
  coinbaseDisplay,
  NO_COINBASE_REASON,
  deriveNodeRole,
  nodeRoleCopy,
  syncFlagsOf,
  blockCellText,
  chaindataSize,
  syncInfoLabel,
  syncInfoTitle,
  type NodeRole,
} from '@/lib/stats-row';
import { resolveNodeEndpoints } from '@/lib/node-endpoints';
import type { ObservedProducerSet, ValidatorSetCounts } from '@/lib/xdpos-panel';
import {
  normAddr,
  nodeTableRole,
  unmonitoredMasternodes,
  txpoolSummary,
  NODE_ROLE_RANK,
  NODE_ROLE_LABEL,
  NODE_ROLE_TITLE,
  type NodeTableRole,
  type TxpoolSummary,
} from '@/lib/stats-operator';
import { formatDurationHuman } from '@/lib/chain-tip-age';
import { deriveAddressSealingState, type SealingBasis } from '@/lib/observed-sealing';
import type { Measured } from '@/lib/measured-contract';
import {
  evaluateNode,
  type ChainVerdictContext,
  type NodeBaselineInput,
  type NodeAdvancementInput,
  type NodeVerdict,
} from '@/lib/stats-underperformance';
import {
  filterNodesNeedingAttention,
  attentionListDataState,
  groupDormantReasons,
  type AttentionFilterResult,
} from '@/lib/stats-attention-filter';
import type { DataState } from '@/lib/data-state';

export interface StatsNodeTableProps {
  nodes: StatsNode[];
  /** Per-chainId best block; 'behind' is measured against the node's own chain. */
  bestBlocks: Record<number, number>;
  /**
   * #913 phase 1 deliverable 4: per-chainId address of the most recently
   * OBSERVED block producer (the `blocks` WS channel's per-block `miner`,
   * newest-first — see lib/stats-row.ts latestProducerByChain()). Optional:
   * callers with no live `blocks` feed (the static /share/[token] SSR page)
   * simply omit it and no row is highlighted — never fabricated.
   */
  latestProducers?: Record<number, string | null>;
  /**
   * #913 phase 3: per-chain Gate-0 + Signal-A context for underperformance
   * verdicts (lib/stats-underperformance.ts evaluateNode) — chain liveness
   * (from `v_stats_network.blocks_fresh`), the tip reference (MUST be
   * `max(stats_blocks.number)`, never `v_stats_network.best_block` — see
   * that module's header for why), and the measured block period.
   *
   * Optional, same convention as `latestProducers` above: a caller that
   * hasn't sourced this yet (the current /stats page plumbs neither
   * `max(stats_blocks.number)` nor per-node 24h coverage/propagation
   * baselines from `skynet.block_propagation`) simply omits it, and no
   * underperformance badge renders for any row — never a fabricated
   * "healthy" or "unmeasured" badge for a signal nobody asked to compute.
   * Once wired, a node whose chain IS present here but whose own baseline
   * data is missing still renders honestly as `Unmeasured` (see
   * `nodeBaselines` below and `evaluateNode`'s contract) — it does not need
   * every input to appear at all; it needs every input it uses to be
   * honest about what it has.
   */
  chainVerdictContext?: Record<number, ChainVerdictContext>;
  /**
   * #913 phase 3 Signal B: per-node coverage/propagation-vs-own-24h-baseline
   * inputs (from `skynet.block_propagation`), keyed by `nodeRowKey(node)`.
   * Optional for the same reason as `chainVerdictContext`; a node present in
   * `chainVerdictContext`'s chain but absent here scores Signal B as
   * unmeasured (0 baseline buckets), never as a fabricated pass.
   */
  nodeBaselines?: Record<string, { coverage: NodeBaselineInput; propagation: NodeBaselineInput }>;
  /**
   * #954 R1: per-node observed block-height advancement over a trailing
   * window (from `skynet.node_metrics`, via `/api/v1/stats/node-
   * advancement`), keyed by `nodeRowKey(node)` — same keying convention as
   * `nodeBaselines`. Optional: a caller that hasn't wired this yet gets the
   * pre-fix conservative fallback wording for any lag-failing/degraded node
   * (see `evaluateLag`'s own doc comment), never a fabricated frozen/
   * losing-ground/syncing classification.
   */
  nodeAdvancements?: Record<string, NodeAdvancementInput>;
  /** #768: number of rows rendered per page (default 25). */
  pageSize?: number;
  /**
   * #872: identifies which logical list `nodes` represents — e.g. the
   * selected chain filter ('all' or a chainId). `nodes` itself is not a
   * reliable identity signal: the WS `nodes` channel replaces the whole
   * array roughly every 10s even when nothing meaningful changed, so keying
   * a page reset off the array reference (or a deep-equality diff of it, an
   * expensive check on this hot path) resets pagination on every routine
   * telemetry push — that was the root cause of #872. `listId` only changes
   * when the caller actually swaps to a different logical list, which is
   * the real "am I looking at a new list" signal. Defaults to 'all' for
   * callers (e.g. the share-snapshot page) that never change which list
   * they show.
   */
  listId?: string | number;
  /**
   * #925 step 4: render only the rows that need attention — failing,
   * degraded, offline, or unmeasured-with-a-reason (lib/stats-attention-
   * filter.ts `filterNodesNeedingAttention`) — with positively-confirmed-
   * healthy ('at-head') nodes counted, not listed. A "show all nodes"
   * toggle (rendered by this component) restores the full, unfiltered
   * census on demand. Defaults to `false` so every existing caller (the
   * static /share/[token] SSR snapshot, and this table's own single-chain
   * drill-in view in StatsPageContent.tsx) keeps today's full-census
   * behaviour unchanged; StatsPageContent.tsx opts in only for its 'all'
   * ("every chain") view. Pagination (#872/#768), grouping, and flash-key
   * identity (#879) are untouched by this — they operate on whichever row
   * array results, exactly as they already tolerate the row count changing
   * on every ~10s WS push for reasons unrelated to filtering.
   */
  exceptionsFirst?: boolean;
  /**
   * #942 part 1: per-chain observed producer sets (#935's
   * `deriveObservedProducerSet`, reused — not a second producer query; see
   * `lib/observed-chain-activity.ts`), sourced from
   * `/api/v1/stats/observed-producers`. Used to classify each row's
   * `NodeRole` (`lib/stats-row.ts` `deriveNodeRole`): whether the node's
   * configured coinbase belongs to an address that has actually produced a
   * block on its chain, combined with the existing `sealingStatus` tri-state
   * (#912). Optional, same convention as `latestProducers`/
   * `chainVerdictContext` above — a caller that hasn't wired this yet (or a
   * chain with no entry here) simply renders every node's role as
   * `follower` if it has a coinbase, never a fabricated sealing claim (see
   * `deriveNodeRole`'s own doc comment).
   */
  observedProducersByChain?: Record<number, Measured<ObservedProducerSet>>;
  /**
   * #946 — per-chain sealing window basis (expected turn interval, derived
   * from this chain's own measured block period × observed validator-set
   * size × the data-justified tolerance — see lib/observed-sealing.ts),
   * sourced from the SAME `/api/v1/stats/observed-producers` batch fetch as
   * `observedProducersByChain` above. Optional, same convention: a chain
   * with no entry here renders every one of its producer-coinbase nodes as
   * `validator_sealing_unmeasured` (never a fabricated "not sealing").
   */
  sealingWindowsByChain?: Record<number, Measured<SealingBasis>>;
  /**
   * #946 — wall-clock reference for "how long ago did this coinbase last
   * produce", passed down (never `Date.now()` read inside a pure
   * derivation) so the sealing verdict is reproducible and testable. Reuses
   * the same 500ms-ticking `now` StatsPageContent already threads through
   * `bestBlocks`' own age computation — one clock, not a second one.
   */
  nowMs?: number | null;
  /**
   * #1207 — per-chain validator set (seated + standby addresses) from
   * /api/v1/stats/xdpos-panel. A chain with no entry renders every node's
   * validator role as unmeasured ("—"), never a guess.
   */
  validatorSetsByChain?: Record<number, ValidatorSetCounts>;
  /**
   * #1213 — the `blocks` WS channel's per-chain recent-blocks ticker (newest
   * first), reused for the Block column's age: a node's reported height is
   * looked up in its chain's window and the recorded block timestamp gives
   * the age. A height outside the window renders "—", never an estimate.
   */
  recentByChain?: Record<string, StatsRecentBlock[]> | null;
}

/** Pure helper: slice a sorted list into a page window. */
export function paginateNodes<T>(items: T[], page: number, pageSize: number): T[] {
  if (pageSize <= 0) return items;
  const start = (page - 1) * pageSize;
  return items.slice(start, start + pageSize);
}

/**
 * #1213 — merge rank-ordered `nodes` with `extras` (unmonitored masternodes)
 * so each extra lands right after the last node of its own rank: an extra of
 * rank r is emitted before the first node whose rank exceeds r. A node with
 * rank -1 (pinned) never has extras placed ahead of it. Extras left over
 * (no node of a higher rank on this page) are appended only when `isLastPage`,
 * so a multi-page chain lists each extra exactly once. Pure and exported for
 * direct unit testing (same precedent as `paginateNodes`).
 */
export type InterleavedRow<T, E> = { kind: 'node'; item: T } | { kind: 'extra'; item: E };

export function interleaveByRank<T, E>(
  nodes: readonly T[],
  rankOf: (n: T) => number,
  extras: readonly { rank: number; item: E }[],
  isLastPage: boolean
): InterleavedRow<T, E>[] {
  const pending = [...extras].sort((a, b) => a.rank - b.rank);
  const out: InterleavedRow<T, E>[] = [];
  for (const n of nodes) {
    const r = rankOf(n);
    while (pending.length > 0 && pending[0]!.rank < r) out.push({ kind: 'extra', item: pending.shift()!.item });
    out.push({ kind: 'node', item: n });
  }
  if (isLastPage) for (const e of pending) out.push({ kind: 'extra', item: e.item });
  return out;
}

/** The inputs that determine "is this still the same logical list?" (#872). */
export interface ListIdentity {
  listId: string | number;
  pageSize: number;
}

/**
 * Pure helper (#872): should switching from `prev` to `next` hard-reset the
 * page to 1? True exactly when the selected list changed (a different
 * chain filter) or the page size changed — never when only the row count
 * changed, since a shrinking-but-same-list case is handled separately by
 * `clampPage` below (landing on the last valid page, not jumping to page 1).
 *
 * Extracted as a pure function so the actual reset decision is unit
 * testable without a DOM — this project's vitest runs in 'node' (no
 * jsdom), so interactive behaviour is verified via extracted pure helpers;
 * see `paginateNodes` above for the same precedent.
 */
export function listIdentityChanged(prev: ListIdentity, next: ListIdentity): boolean {
  return prev.listId !== next.listId || prev.pageSize !== next.pageSize;
}

/**
 * Pure helper (#872): clamp `page` into the valid [1, totalPages] range.
 * Used to land on the last valid page when the list shrinks (fewer rows on
 * the current chain, nodes dropping off between broadcasts, etc.) instead
 * of stranding the user on a now-empty page.
 */
export function clampPage(page: number, totalPages: number): number {
  const safeTotalPages = Math.max(1, totalPages);
  return Math.min(Math.max(page, 1), safeTotalPages);
}

/**
 * #925 step 4: folds the "show all nodes" toggle into the same list-identity
 * signal #872's `listIdentityChanged` already uses to decide whether to
 * reset pagination to page 1. Toggling exceptions-only <-> full census is a
 * deliberate view swap — the user asked for a DIFFERENT logical list, the
 * same kind of event as switching chains — so it must reset to page 1 too,
 * never land on whatever page happened to be valid for the other list.
 *
 * Deliberately NOT folded into a change to `listIdentityChanged` itself
 * (that function stays untouched, per the epic's "keep #872 internals
 * untouched" constraint) — this only composes the KEY fed into it. The
 * other half of the pagination sharp edge — a node organically entering or
 * leaving the attention set on a routine WS push — does NOT change this
 * identity (same `listId`, same `showAllNodes`) and is handled entirely by
 * the pre-existing `clampPage` effect reacting to `totalPages`, exactly as
 * it already handles any other row-count change. Pure and exported for
 * direct unit testing, same precedent as `listIdentityChanged`/`clampPage`.
 */
export function effectiveListIdentity(
  listId: string | number,
  exceptionsFirst: boolean,
  showAllNodes: boolean
): string | number {
  if (!exceptionsFirst) return listId;
  return `${String(listId)}::${showAllNodes ? 'all' : 'attention'}`;
}

/**
 * #869: does the node's self-reported `network` string agree with its
 * chainId?
 *
 * `unknown` is deliberately its own state, distinct from `mismatched`. Chain
 * admission is dynamic (#826) — any chain presenting a valid secret is
 * admitted, so the live fleet carries chain ids with no registry entry
 * (375 nodes across 35 distinct chain ids at last count). A chain id absent
 * from the registry is *unrecognized*, not *wrong* — flagging it as an error
 * would put a cross against most of the fleet.
 */
export type NetworkConsistency = 'consistent' | 'mismatched' | 'unknown';

const KNOWN_CHAIN_IDS = new Set(listChains().map(cfg => cfg.chainId));

/** Exported for direct unit testing (#869) — see paginateNodes for precedent. */
export function networkConsistency(node: StatsNode): NetworkConsistency {
  if (node.chainId == null) return 'unknown';
  if (!KNOWN_CHAIN_IDS.has(node.chainId)) return 'unknown';
  return node.network === getChainConfig(node.chainId).network ? 'consistent' : 'mismatched';
}

/**
 * Per-row network-consistency glyph (#869), rendered ONLY for the two
 * "exception" states (#913: "show only when they fire") — the caller below
 * never invokes this for the 'consistent' case. A 65-row table where every
 * row silently agrees does not need 65 checkmarks; a mismatch or an
 * unrecognized chain id is the thing worth a viewer's attention. The
 * underlying three-state classification (`networkConsistency`) is
 * unchanged — this only narrows when the glyph renders.
 */
function NetworkConsistencyBadge({ node }: { node: StatsNode }) {
  const state = networkConsistency(node);

  if (state === 'mismatched') {
    const expected = getChainConfig(node.chainId as number).network;
    const label = `Network mismatch: node reports "${node.network ?? '—'}" but chain id ${node.chainId} expects "${expected}"`;
    return (
      <span role="img" aria-label={label} title={label} className="inline-flex items-center">
        <X className="w-3.5 h-3.5 text-[var(--critical)]" aria-hidden="true" />
      </span>
    );
  }

  if (state === 'unknown') {
    const label =
      node.chainId == null
        ? 'Network unknown: node reported no chain id'
        : `Chain id ${node.chainId} is not in the registry — dynamically admitted, not necessarily wrong`;
    return (
      <span role="img" aria-label={label} title={label} className="inline-flex items-center">
        <HelpCircle className="w-3.5 h-3.5 text-[var(--text-tertiary)]" aria-hidden="true" />
      </span>
    );
  }

  return null;
}

/**
 * #888: badge every row with where its data comes from. Of the ~393 nodes
 * visible on /stats, 3 are agent-managed (have a skynet.api_keys row and run
 * the SkyNet agent) and ~390 are ethstats-discovered peers. The ethstats wire
 * protocol carries no disk/IOPS/host-resource fields at all, so those are
 * structurally impossible for peers, not merely missing — a viewer must be
 * able to tell "fine, just unmeasurable this way" apart from "broken".
 *
 * Reuses lib/node-source.ts's already-shipped classification (#877) rather
 * than reintroducing the logic here. `node.hasApiKey` is optional on the
 * wire type for backward compatibility with payloads that predate the field
 * (see the doc comment on StatsNode) — treated as "not known to be managed"
 * i.e. a peer, per that field's own contract.
 */
function NodeSourceBadge({ node }: { node: StatsNode }) {
  const info = nodeSourceInfo(deriveNodeSource(Boolean(node.hasApiKey)));
  const isManaged = info.source === 'managed';
  return (
    <span
      title={info.description}
      className={
        isManaged
          ? 'inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium bg-[var(--accent-blue)]/15 text-[var(--accent-blue)]'
          : 'inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium bg-[var(--bg-hover)] text-[var(--text-tertiary)]'
      }
    >
      {info.label}
    </span>
  );
}

function truncateAddress(addr: string): string {
  if (addr.length <= 12) return addr;
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

/**
 * #912: three states, never two. Rendered inside the Flags column — this is
 * the SELF-REPORTED signal only (`node.mining`), kept distinct from #946's
 * OBSERVED sealing verdict (`ValidatorSealingFlag` below) per the epic's
 * instruction to keep the two "clearly distinguished... the two disagreeing
 * is itself informative" rather than merge them. "Not sealing" (measured
 * false) is the default/expected state for most rows on most pushes and
 * renders nothing; only the two exception cases (currently sealing, or
 * genuinely unknown) render a badge. Shape AND text differ between the two
 * (a filled dot + "Sealing" vs a question-mark glyph + "Unknown"), never
 * colour alone.
 */
function SealingFlag({ node }: { node: StatsNode }) {
  const status = sealingStatus(node);
  if (!status.measured) {
    const label = `Self-reported sealing status unknown — ${status.reason}`;
    return (
      <span
        title={label}
        aria-label={label}
        className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium bg-[var(--bg-hover)] text-[var(--text-tertiary)]"
      >
        <HelpCircle className="w-3 h-3" aria-hidden="true" />
        Unknown
      </span>
    );
  }
  if (!status.value) return null; // not sealing: the silent, default state
  return (
    <span
      title="Self-reports mining: true (this is the RAW self-report, not the observed verdict — see the Validator role badge)"
      className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium bg-[var(--success)]/15 text-[var(--success)]"
    >
      ● Sealing (self-reported)
    </span>
  );
}

/**
 * #946: the OBSERVED sealing verdict, replacing #942 part 1's
 * self-report-driven `ValidatorAddressFlag`. Renders for every state except
 * the two silent defaults (`follower`/`no_etherbase`) — including
 * `sealing_validator` now, which previously needed no separate badge here
 * because it always coincided with `SealingFlag`'s self-report chip; #946
 * derives sealing from OBSERVED block production instead, so the two can
 * now diverge (in fact do, fleet-wide: mining IS TRUE measures 0 across the
 * entire fleet). Four distinct shapes, never colour alone:
 *   - `sealing_validator` — filled pill, filled dot (the identified instance).
 *   - `sealing_ambiguous` — filled pill, a "⇄" glyph (sealing, but which
 *     instance is undetermined — never rendered as a confident dot).
 *   - `validator_not_sealing` / `validator_sealing_unmeasured` — dashed
 *     border (the same "known validator address, not currently confirmed
 *     sealing" family #942 part 1 established).
 */
function ValidatorSealingFlag({ role, coinbase }: { role: NodeRole; coinbase: ReturnType<typeof coinbaseDisplay> }) {
  if (role.state === 'follower' || role.state === 'no_etherbase') return null;
  const { badge, detail } = nodeRoleCopy(role, coinbase);

  if (role.state === 'sealing_validator') {
    return (
      <span
        title={detail}
        aria-label={detail}
        className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium bg-[var(--success)]/15 text-[var(--success)]"
      >
        ● {badge}
      </span>
    );
  }
  if (role.state === 'sealing_ambiguous') {
    return (
      <span
        title={detail}
        aria-label={detail}
        className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium bg-[var(--warning)]/15 text-[var(--warning)]"
      >
        ⇄ {badge}
      </span>
    );
  }
  return (
    <span
      title={detail}
      aria-label={detail}
      className="inline-flex items-center gap-1 rounded-xl border border-dashed border-[var(--accent-blue)] px-2 py-0.5 text-xs font-medium text-[var(--accent-blue)]"
    >
      {badge}
    </span>
  );
}

function OfflineFlag({ lastReport }: { lastReport: string | null }) {
  return (
    <span
      title={`Node has not reported within the freshness window${lastReport ? ` — last report ${lastReport}` : ''}`}
      className="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium bg-[var(--critical)]/15 text-[var(--critical)]"
    >
      ○ Offline{lastReport ? <span className="ml-1 font-normal opacity-80">{lastReport}</span> : null}
    </span>
  );
}

/** Copy-to-clipboard icon button with a transient "Copied" state. */
function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const timeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timeout.current) clearTimeout(timeout.current);
  }, []);
  return (
    <button
      type="button"
      onClick={async () => {
        if (await copyToClipboard(value)) {
          setCopied(true);
          if (timeout.current) clearTimeout(timeout.current);
          timeout.current = setTimeout(() => setCopied(false), 1500);
        }
      }}
      aria-label={`${label} ${value}`}
      title={copied ? 'Copied' : label}
      className="inline-flex items-center text-[var(--text-tertiary)] hover:text-[var(--text-primary)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent-blue)]"
    >
      <Copy className="w-3 h-3" aria-hidden="true" />
    </button>
  );
}

function SyncingFlag() {
  return (
    <span
      title="Node reports it is syncing"
      className="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium bg-[var(--warning)]/15 text-[var(--warning)]"
    >
      ◐ Syncing
    </span>
  );
}

/**
 * #946 — resolve one row's OBSERVED sealing state (the input `deriveNodeRole`
 * combines with #935's producer-membership check to classify `NodeRole`).
 * Pure and exported for direct unit testing, same precedent as
 * `resolveNodeVerdict` below.
 *
 * Three `null`-shaped "nothing to measure yet" cases, all distinct from a
 * real verdict:
 *   - no chainId/coinbase on the node at all;
 *   - no `sealingWindowsByChain` entry for this chain yet (route not
 *     resolved) — `deriveNodeRole` then falls back to `follower` exactly as
 *     it always has for "no producer data yet";
 *   - no `nowMs` yet (the ticking clock hasn't fired its first tick).
 * A chain WITH an entry that is itself `unmeasured` (period and/or
 * validator-set size unavailable) returns `{ state: 'unmeasured', reason }`
 * — `deriveNodeRole` renders that as `validator_sealing_unmeasured`, never
 * as a fabricated "not sealing".
 */
export function resolveNodeSealingState(
  node: Pick<StatsNode, 'chainId' | 'coinbase'>,
  sealingWindowsByChain: Record<number, Measured<SealingBasis>> | undefined,
  lastProducedByChain: ReadonlyMap<number, ReadonlyMap<string, { lastBlockNumber: number; lastBlockTs: string }>>,
  coinbaseCountsLowerByChain: Record<number, Record<string, number>> | undefined,
  nowMs: number | null | undefined
): ReturnType<typeof deriveAddressSealingState> | { state: 'unmeasured'; reason: string } | null {
  if (node.chainId == null || !node.coinbase) return null;
  const windowMeasured = sealingWindowsByChain?.[node.chainId];
  if (!windowMeasured) return null;
  if (!windowMeasured.measured) return { state: 'unmeasured', reason: windowMeasured.reason };
  if (nowMs == null) return null;

  const lower = node.coinbase.toLowerCase();
  const last = lastProducedByChain.get(node.chainId)?.get(lower);
  if (!last) return null; // never produced — deriveNodeRole's producerAddresses check already resolves this to `follower`.

  const nodeCount = coinbaseCountsLowerByChain?.[node.chainId]?.[lower] ?? 0;
  return deriveAddressSealingState({
    lastBlockNumber: last.lastBlockNumber,
    lastBlockTs: last.lastBlockTs,
    nodeCount,
    windowSeconds: windowMeasured.value.windowSeconds,
    toleranceTurns: windowMeasured.value.toleranceTurns,
    nowMs,
  });
}

/**
 * #913 phase 3: resolve one row's underperformance verdict (Gate 0 + Signal
 * A lag-vs-true-tip + Signal B coverage/propagation-vs-own-baseline — see
 * lib/stats-underperformance.ts). Pure and exported for direct unit testing,
 * same precedent as `paginateNodes`/`networkConsistency` above.
 *
 * Returns `null` — not a fabricated verdict of any kind — when the caller
 * hasn't wired `chainVerdictContext` for this row's chain at all (the
 * feature is dormant for that chain, same as `latestProducers` being
 * omitted leaves no row highlighted). Once a chain IS present, a node with
 * no baseline entry still gets `evaluateNode`'s honest treatment (Signal B
 * unmeasured, Signal A still scored) rather than returning `null` again —
 * `null` here means "nothing was asked to be measured", not "this specific
 * node has no data".
 */
export function resolveNodeVerdict(
  node: Pick<StatsNode, 'chainId' | 'blockNumber' | 'active'>,
  rowKey: string,
  chainVerdictContext: Record<number, ChainVerdictContext> | undefined,
  nodeBaselines: Record<string, { coverage: NodeBaselineInput; propagation: NodeBaselineInput }> | undefined,
  /** #954 R1 — optional, same convention as `nodeBaselines`: omitted means
   *  no advancement data was wired for this row, so a lag-failing/degraded
   *  node keeps the pre-fix conservative wording rather than a fabricated
   *  frozen/losing-ground/syncing claim. */
  nodeAdvancements?: Record<string, NodeAdvancementInput>
): NodeVerdict | null {
  if (node.chainId == null) return null;
  const chainCtx = chainVerdictContext?.[node.chainId];
  if (!chainCtx) return null;
  const noBaseline: NodeBaselineInput = { current: null, baseline: null, bucketCount: 0 };
  const baselines = nodeBaselines?.[rowKey];
  return evaluateNode(
    {
      blockNumber: node.blockNumber,
      active: node.active,
      coverage: baselines?.coverage ?? noBaseline,
      propagation: baselines?.propagation ?? noBaseline,
      advancement: nodeAdvancements?.[rowKey],
    },
    chainCtx
  );
}

/**
 * #933 — reconciles the row's "N behind" text with the underperformance
 * verdict badge instead of letting them be computed two different ways.
 * Before this, the red "behind" number came from `bestBlocks` (seeded from
 * `v_stats_network.best_block`/nodes' own reported heights — a reporting-
 * node-derived max, StatsPageContent.tsx) while the `Unmeasured`/`Failing`
 * badge next to it came from `evaluateNode`'s own `chain.tip`-derived lag
 * (lib/stats-underperformance.ts, never `best_block` — see that module's
 * header). The two CAN disagree, and did: a live capture showed a node
 * simultaneously rendering "32,038,894 behind" in red and reading
 * `Unmeasured` in the attention list — the two numbers came from different
 * tip references at different WS-channel ticks.
 *
 * Once a verdict exists, this makes the disagreement structurally
 * impossible by preferring the SAME lag figure the verdict itself scored:
 *   - `verdict` is `null` (chain not wired for the new engine at all): keep
 *     the legacy `bestBlocksBehind` — unchanged behaviour for rows the new
 *     engine has never reached.
 *   - `'unmeasured'`: render nothing. Showing any number here is exactly the
 *     bug — a figure next to a badge that says "cannot grade this".
 *   - `'offline'`: keep the legacy figure — a last-known lag is still useful
 *     context for a node that has gone silent, and is not contradicted by
 *     any verdict-badge number (`UnderperformanceFlag` renders nothing for
 *     `'offline'`, see below).
 *   - `'at-head' | 'degraded' | 'failing'`: use the verdict's OWN
 *     `components.lag.details.behind` — the exact figure `evaluateNode`
 *     scored, computed against the exact same (now #933-hardened) tip.
 */
export function resolveDisplayBehind(bestBlocksBehind: number | null, verdict: NodeVerdict | null): number | null {
  if (verdict == null) return bestBlocksBehind;
  if (verdict.state === 'unmeasured') return null;
  if (verdict.state === 'offline') return bestBlocksBehind;
  return verdict.components.lag.details.behind;
}

/**
 * #913 phase 3: the underperformance verdict badge. Renders nothing for
 * `null` (feature dormant for this row — see `resolveNodeVerdict`), nothing
 * for `'at-head'` (the silent nominal case, same convention as `SealingFlag`
 * above), and nothing for `'offline'` (already flagged by `OfflineFlag`
 * above in this same cell — this must not render a second, redundant
 * badge). `'degraded'`/`'failing'`/`'unmeasured'` always render visibly:
 * shape AND text differ across all three (▲/✕/? glyphs, distinct labels),
 * never colour alone, and `unmeasured` is never silently indistinguishable
 * from the healthy silent case — the #913 honesty requirement that a node
 * which cannot be evaluated must read unmeasured with a reason, never
 * healthy, never underperforming.
 */
function UnderperformanceFlag({ verdict }: { verdict: NodeVerdict | null }) {
  if (!verdict || verdict.state === 'at-head' || verdict.state === 'offline') return null;

  if (verdict.state === 'unmeasured') {
    const label = `Underperformance unmeasured — ${verdict.reason}`;
    return (
      <span
        title={label}
        aria-label={label}
        className="inline-flex items-center gap-1 rounded-full border border-dashed border-[var(--border-subtle)] px-2 py-0.5 text-xs font-medium text-[var(--text-muted)]"
      >
        <HelpCircle className="w-3 h-3" aria-hidden="true" />
        Unmeasured
      </span>
    );
  }

  // #954 R1 — a node that is behind but converging (its own advancement
  // rate is at or above the chain's own measured production rate) is NOT an
  // incident: a distinct, non-alarming chip, never silence (silence next to
  // a huge red "behind" figure in the Block column would read as "nothing
  // was checked") and never the Failing/Degraded chip below.
  if (verdict.state === 'syncing') {
    const adv = verdict.components.lag.details.advancement;
    const rateText =
      adv != null
        ? ` — importing ~${Math.round(adv.nodeBlocksPerHour).toLocaleString()} blocks/h vs chain ~${Math.round(adv.chainBlocksPerHour).toLocaleString()} blocks/h`
        : '';
    const label = `Syncing — behind, but converging${rateText}`;
    return (
      <span
        title={label}
        aria-label={label}
        className="inline-flex items-center gap-1 rounded-full border border-solid border-[var(--accent-blue)] px-2 py-0.5 text-xs font-medium text-[var(--accent-blue)]"
      >
        ◑ Syncing
      </span>
    );
  }

  const isFailing = verdict.state === 'failing';
  const lagDetails = verdict.components.lag.details;
  const lagText =
    lagDetails.behind != null
      ? `${lagDetails.behind.toLocaleString()} block${lagDetails.behind === 1 ? '' : 's'} behind the chain tip` +
        (lagDetails.lagSeconds != null ? ` (~${Math.round(lagDetails.lagSeconds).toLocaleString()}s)` : '')
      : 'lag not measured for this node';
  const label = `${isFailing ? 'Failing' : 'Degraded'} — ${lagText} · verdict score ${verdict.score}/100`;
  return (
    <span
      title={label}
      aria-label={label}
      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${
        isFailing
          ? 'bg-[var(--critical)]/15 text-[var(--critical)]'
          : 'bg-[var(--warning)]/15 text-[var(--warning)]'
      }`}
    >
      {isFailing ? '✕' : '▲'} {isFailing ? 'Failing' : 'Degraded'}
    </span>
  );
}

/**
 * "Exceptions-only badges" column (#913 phase 1 de-duplication): the
 * always-true "● Active" dot is dropped entirely (constraint list — it
 * carried zero information on every fresh row measured), offline/syncing
 * only render when they fire, the sealing tri-state (#912) only renders
 * for its two non-default outcomes, and the network-consistency glyph only
 * renders for its two exception outcomes. An empty cell (no badges at all)
 * is itself meaningful: active, not syncing, not sealing, network self-
 * report consistent — the fully-nominal case, silently.
 *
 * #913 phase 3 adds one more exception-only entry: the underperformance
 * verdict badge (`UnderperformanceFlag`, see above), positioned last so the
 * existing badges' order and meaning are unchanged for every row that
 * doesn't have this new signal wired up (`verdict` is `null` on every such
 * row today, per `resolveNodeVerdict`'s contract).
 */
function FlagsCell({
  node,
  verdict,
  role,
  lastReport,
}: {
  node: StatsNode;
  verdict: NodeVerdict | null;
  role: NodeRole;
  lastReport: string | null;
}) {
  const netState = networkConsistency(node);
  const badges: React.ReactNode[] = [];

  if (!node.active) {
    badges.push(<OfflineFlag key="offline" lastReport={lastReport} />);
  } else if (node.syncing) {
    badges.push(<SyncingFlag key="syncing" />);
  }

  badges.push(<SealingFlag key="sealing" node={node} />);
  badges.push(<ValidatorSealingFlag key="validator-sealing" role={role} coinbase={coinbaseDisplay(node)} />);

  if (netState !== 'consistent') {
    badges.push(<NetworkConsistencyBadge key="network" node={node} />);
  }

  badges.push(<UnderperformanceFlag key="underperformance" verdict={verdict} />);

  const rendered = badges.filter(Boolean);
  // SealingFlag itself may render null (the silent "not sealing" case) —
  // React.ReactNode filtering above only drops the array *entries*, not
  // null returns from inside SealingFlag, so an all-null render still
  // produces an (empty) wrapping span, which is fine: it costs nothing
  // visually and keeps the cell markup uniform across rows.
  if (rendered.length === 0) return null;
  return <span className="inline-flex flex-wrap items-center gap-1">{rendered}</span>;
}

/**
 * #913 phase 1: "configured coinbase" — never presented as validator
 * identity. Coinbase is a shared etherbase (measured: one address covers 8
 * of 11 nodes on chain 20931; two addresses cover 10 of 14 on chain 34093,
 * several named "-follower"), so the honest presentation is the truncated
 * value plus how many OTHER nodes on this chain share it, a copy
 * affordance (public page, no session to persist a "copied" toast further
 * than a moment), and an explorer link only when the chain registry has
 * one (lib/chains.ts explorerBaseUrl — never fabricate a link for a chain
 * with none). The full value moves to the expansion row.
 */
const ROLE_CLASS: Record<NodeTableRole, string> = {
  seated: 'bg-[var(--success)]/15 text-[var(--success)]',
  standby: 'bg-[var(--accent-blue)]/15 text-[var(--accent-blue)]',
  producer: 'border border-dashed border-[var(--accent-blue)] text-[var(--accent-blue)]',
  not_masternode: 'bg-[var(--bg-hover)] text-[var(--text-tertiary)]',
  not_seated: 'bg-[var(--bg-hover)] text-[var(--text-tertiary)]',
  unmeasured: 'text-[var(--text-tertiary)]',
};

/** #1213: the Role column — seated / standby / producer / full node, or "—" with its reason. */
function RoleChip({ role }: { role: NodeTableRole }) {
  return (
    <span
      title={NODE_ROLE_TITLE[role]}
      aria-label={`Role: ${role === 'unmeasured' ? 'unmeasured' : NODE_ROLE_LABEL[role]}`}
      className={`inline-flex items-center rounded-full px-1.5 py-0.5 text-xs font-medium ${ROLE_CLASS[role]}`}
    >
      {NODE_ROLE_LABEL[role]}
    </span>
  );
}

/**
 * Shared cell shell (#1213): `data-label` is what the narrow-screen card
 * layout (app/globals.css `.stats-node-table`) prints before each value;
 * the thead stays clipped (not display:none) so headers remain for assistive tech.
 */
function Td({
  label,
  className = '',
  title,
  colSpan,
  children,
}: {
  label?: string;
  className?: string;
  title?: string;
  colSpan?: number;
  children?: React.ReactNode;
}) {
  return (
    <td data-label={label} title={title} colSpan={colSpan} className={`px-3 py-1.5 ${className}`}>
      {children}
    </td>
  );
}

function CoinbaseCell({
  node,
  shareCount,
  explorerBaseUrl,
}: {
  node: Pick<StatsNode, 'coinbase'>;
  shareCount: number;
  explorerBaseUrl: string | null;
}) {
  const display = coinbaseDisplay(node);

  if (display.state === 'unknown') {
    return (
      <span className="text-[var(--text-tertiary)]" title="This node has not reported its own coinbase">
        —
      </span>
    );
  }

  // #935: 0x0000…0000 means "no etherbase configured" — an ordinary state
  // for a non-sealing follower, never rendered as an address and never a
  // bare blank cell (which would be indistinguishable from `unknown` above).
  if (display.state === 'not_configured') {
    return (
      <span className="text-xs italic text-[var(--text-tertiary)]" title={NO_COINBASE_REASON}>
        No coinbase configured
      </span>
    );
  }

  const coinbase = display.address;

  return (
    <span className="inline-flex items-center gap-1">
      <span className="font-mono text-sm text-[var(--text-secondary)]" title={coinbase}>
        {truncateAddress(coinbase)}
      </span>
      {shareCount > 1 && (
        <span
          title={`Configured coinbase shared by ${shareCount} nodes on this chain — not a unique validator identity`}
          className="inline-flex items-center rounded-full px-1.5 py-0.5 text-xs font-medium bg-[var(--bg-hover)] text-[var(--text-tertiary)]"
        >
          {`×${shareCount}`}
        </span>
      )}
      <CopyButton value={coinbase} label="Copy configured coinbase" />
      {explorerBaseUrl && (
        <a
          href={`${explorerBaseUrl}/address/${coinbase}`}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`View ${coinbase} on the block explorer`}
          title="View on explorer"
          className="inline-flex items-center text-[var(--text-tertiary)] hover:text-[var(--accent-blue)]"
        >
          <ExternalLink className="w-3 h-3" aria-hidden="true" />
        </a>
      )}
    </span>
  );
}

interface NodeTableRowProps {
  node: StatsNode;
  /** Already reconciled against `verdict` by the caller via
   *  `resolveDisplayBehind` (#933) — never the raw `bestBlocks`-derived
   *  figure directly, so this can never contradict the verdict badge
   *  rendered alongside it. */
  behind: number | null;
  /** #1213: age of the node's reported block from the chain's recent-blocks window; null = outside the window. */
  blockAgeMs: number | null;
  rowNumber: number;
  flashing: boolean;
  flashGen: number;
  coinbaseShareCount: number;
  isLatestProducerMatch: boolean;
  expanded: boolean;
  onToggleExpand: (rowKey: string) => void;
  rowKey: string;
  columnCount: number;
  /** #913 phase 3: this row's underperformance verdict, or `null` when the
   *  feature is dormant (see `resolveNodeVerdict`). */
  verdict: NodeVerdict | null;
  /**
   * #942 part 1: the observed producer-address Set for THIS row's chain
   * (lowercased), or `undefined` when the caller has no producer data for
   * this chain yet. Role (`deriveNodeRole`) is computed inside this
   * component (not by the caller) so it can reuse the `client.name` this
   * component already derives via `parseClient` — no second parse.
   */
  producerAddresses: ReadonlySet<string> | undefined;
  /** #946 — this row's precomputed observed-sealing state (`resolveNodeSealingState`), threaded straight into `deriveNodeRole`. */
  sealingState: ReturnType<typeof resolveNodeSealingState>;
  /** #1148: viewer-hidden column keys (see HIDEABLE_COLUMNS). */
  hidden: ReadonlySet<string>;
  pinned: boolean;
  onTogglePin: (rowKey: string) => void;
  /** #1213: Role column value (validator set, else observed producer, else unmeasured). */
  tableRole: NodeTableRole;
  /** #1207: last block sealed by this node's own coinbase (observed producers), or null. */
  lastSealed: { lastBlockNumber: number; lastBlockTs: string } | null;
  nowMs: number | null | undefined;
}

/** "N ago" from an ISO timestamp against the page's ticking clock; null when either is missing. */
function agoText(iso: string | null | undefined, nowMs: number | null | undefined): string | null {
  const t = iso ? Date.parse(iso) : NaN;
  return nowMs != null && Number.isFinite(t) ? `${formatDurationHuman(Math.max(0, nowMs - t))} ago` : null;
}

function Dash({ title }: { title: string }) {
  return (
    <span className="text-[var(--text-tertiary)]" title={title}>
      —
    </span>
  );
}

function LastSealedText({
  lastSealed,
  nowMs,
}: {
  lastSealed: { lastBlockNumber: number; lastBlockTs: string } | null;
  nowMs: number | null | undefined;
}) {
  if (!lastSealed) return <Dash title="No block sealed by this coinbase in the observed window (or no coinbase reported)" />;
  const ago = agoText(lastSealed.lastBlockTs, nowMs);
  return (
    <>
      <span className="block">{`#${lastSealed.lastBlockNumber.toLocaleString()}`}</span>
      {ago && <span className="block text-xs text-[var(--text-tertiary)]">{ago}</span>}
    </>
  );
}

/**
 * One /stats table row (#879).
 *
 * Extracted out of StatsNodeTable's `.map` so the one-shot flash animation
 * can be replayed on every real telemetry change WITHOUT the row's own React
 * `key` ever changing. Previously the row's key was
 * `${node.name}-${node.ip ?? idx}-${flashGen}`:
 *
 *  - it did not include chainId, so it was exactly as collision-prone as the
 *    `nodeRowKey` string #848 fixed — that fix only touched the *diff/flash*
 *    key in lib/stats-freshness.ts, never the actual `<tr key=...>` here, so
 *    the fix never reached the identity React reconciliation actually uses;
 *  - appending `flashGen` meant the key changed on almost every ~10s WS push
 *    for almost every active row, because diffChangedNodeKeys fires on ANY
 *    blockNumber/peers/pending change — i.e. constantly, for a healthy node
 *    ("block height, peer count, latency ... continue updating normally
 *    while the indicator flashes", #879). A changed key forces React to
 *    unmount the old `<tr>` and mount a brand new one every push.
 *
 * Two nodes that collide on name+ip (masked anon IPs; #848 measured 26 such
 * collisions live) but sit on different chains can therefore end up with
 * IDENTICAL keys on some renders (whenever their independent flashGen
 * counters happen to coincide) — React then reuses one fiber/DOM node for
 * two logically different nodes, and as the table's blockNumber sort
 * reorders rows, that shared DOM position swaps between the two nodes'
 * `active`/`syncing` state across successive WS pushes. That reads exactly
 * like "the online status indicator flickers" even though neither node's
 * own status ever actually changed.
 *
 * Fix: the `<tr>` key is `nodeRowKey(node)` (stable, chainId-disambiguated,
 * never touched by flashGen — see StatsNodeTable below). To still replay the
 * flash animation on consecutive real changes to the SAME row (where the
 * `flashing` class string would otherwise stay textually identical between
 * renders and a browser won't restart an already-applied CSS animation),
 * this component forces a reflow and re-adds the class itself instead of
 * relying on a remount.
 *
 * #913 phase 1: this component now renders a Fragment of TWO `<tr>`s — the
 * main row plus an optional expansion row — but the *identity* React uses
 * to reconcile this row is still exactly `key={rowKey}` on the
 * `<NodeTableRow>` element at the call site (unchanged). Neither new `<tr>`
 * needs its own key since they are not themselves array elements.
 */
const NodeTableRow = memo(function NodeTableRow({
  node,
  behind,
  blockAgeMs,
  rowNumber,
  flashing,
  flashGen,
  coinbaseShareCount,
  isLatestProducerMatch,
  expanded,
  onToggleExpand,
  rowKey,
  columnCount,
  verdict,
  producerAddresses,
  sealingState,
  hidden,
  pinned,
  onTogglePin,
  tableRole,
  lastSealed,
  nowMs,
}: NodeTableRowProps) {
  const rowRef = useRef<HTMLTableRowElement | null>(null);

  useEffect(() => {
    // flashGen only increments when this row is in the current diff, i.e.
    // exactly when `flashing` is true for this render — 0 means "never
    // flashed yet", nothing to restart.
    if (flashGen === 0) return;
    const el = rowRef.current;
    if (!el) return;
    el.classList.remove('animate-node-row-flash');
    void el.offsetWidth; // force reflow so the re-added class restarts the keyframe animation
    el.classList.add('animate-node-row-flash');
    // Deliberately keyed on flashGen alone — it is the single source of
    // truth for "a new change just happened to this row"; re-running this
    // for unrelated prop changes (e.g. `behind` recomputed from a new best
    // block) would restart the animation for reasons unrelated to this row.
  }, [flashGen]);

  const chainCfg = node.chainId != null ? getChainConfig(node.chainId) : null;
  const client = parseClient(node.clientVersion, node.clientType);
  // #1192 G4: version label = client_version build tag + commit, not the ethstats name.
  const build = parseClientBuild(node.clientVersion);
  // #942 part 1 / #946 — see deriveNodeRole's own doc comment for why
  // coinbase membership alone never asserts sealing, and why self-reported
  // mining alone never does either.
  const role = deriveNodeRole(node, client.name, producerAddresses, sealingState);
  const geoParts: string[] = [];
  if (node.country) geoParts.push(node.country);
  if (node.lat != null && node.lng != null) geoParts.push(`${node.lat.toFixed(2)}, ${node.lng.toFixed(2)}`);
  const lastReport = agoText(node.lastSeen, nowMs);
  const expansionId = `stats-row-detail-${rowKey}`;
  const aliases = node.aliases ?? [];

  return (
    <>
      <tr
        ref={rowRef}
        data-offline={node.active ? undefined : 'true'}
        className={`hover:bg-[var(--bg-hover)] transition-colors${flashing ? ' animate-node-row-flash' : ''}${
          isLatestProducerMatch ? ' bg-[var(--accent-blue)]/5' : ''
        }${node.active ? '' : ' opacity-70'}`}
      >
        <Td className="stats-row-ctl text-[var(--text-tertiary)] font-mono-nums">
          <span className="inline-flex items-center gap-1.5">
            {flashing && (
              <span
                data-testid="node-fresh-dot"
                aria-hidden="true"
                className="inline-block w-1.5 h-1.5 rounded-full bg-[var(--success)] animate-node-dot-flash"
              />
            )}
            {rowNumber}
          </span>
        </Td>
        <Td className="stats-row-ctl">
          <button
            type="button"
            onClick={() => onTogglePin(rowKey)}
            aria-pressed={pinned}
            aria-label={pinned ? `Unpin ${node.name}` : `Pin ${node.name}`}
            title={pinned ? 'Unpin node' : 'Pin node to top'}
            className={`inline-flex items-center justify-center hover:text-[var(--text-primary)] ${
              pinned ? 'text-[var(--accent-blue)]' : 'text-[var(--text-tertiary)]'
            }`}
          >
            <Pin className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </Td>
        <Td className="stats-row-ctl">
          <button
            type="button"
            onClick={() => onToggleExpand(rowKey)}
            aria-expanded={expanded}
            aria-controls={expansionId}
            aria-label={expanded ? `Collapse details for ${node.name}` : `Expand details for ${node.name}`}
            title={expanded ? 'Collapse details' : 'Expand details'}
            className="inline-flex items-center justify-center text-[var(--text-tertiary)] hover:text-[var(--text-primary)]"
          >
            <ChevronDown
              className={`w-3.5 h-3.5 transition-transform${expanded ? '' : ' -rotate-90'}`}
              aria-hidden="true"
            />
          </button>
        </Td>
        <Td
          label="Node"
          className="stats-row-name text-base font-medium text-[var(--text-primary)] max-w-[220px] truncate"
          title={node.name}
        >
          {compactNodeName(node.name)}
          <span className="ml-1 align-middle">
            <CopyButton value={node.name} label="Copy node name" />
          </span>
          {aliases.length > 0 && (
            <span
              title={`Also seen as: ${aliases.join(', ')} — same chain and coinbase, folded into this row`}
              className="ml-1.5 inline-flex items-center rounded-full px-1.5 py-0.5 text-xs font-medium bg-[var(--bg-hover)] text-[var(--text-tertiary)] align-middle"
            >
              {`+${aliases.length} alias${aliases.length === 1 ? '' : 'es'}`}
            </span>
          )}
          {isLatestProducerMatch && (
            <span
              title="This node's configured coinbase matches the chain's latest observed block producer. Coinbase can be shared by several nodes, so this shows consistency, not unique identification."
              className="ml-1.5 inline-flex items-center rounded-full px-1.5 py-0.5 text-xs font-medium bg-[var(--accent-blue)]/15 text-[var(--accent-blue)] align-middle"
            >
              ★ latest producer
            </span>
          )}
        </Td>
        {!hidden.has('role') && (
          <Td label="Role" className="whitespace-nowrap">
            <RoleChip role={tableRole} />
          </Td>
        )}
        {!hidden.has('source') && (
          <Td label="Source" className="whitespace-nowrap stats-col-secondary">
            <NodeSourceBadge node={node} />
          </Td>
        )}

        {!hidden.has('coinbase') && (
          <Td label="Coinbase" className="whitespace-nowrap">
            <CoinbaseCell node={node} shareCount={coinbaseShareCount} explorerBaseUrl={chainCfg?.explorerBaseUrl ?? null} />
          </Td>
        )}

        {!hidden.has('client') && (
          <Td label="Client" className="whitespace-nowrap">
            <span className="text-sm font-medium text-[var(--text-primary)]">{client.name}</span>
            {client.version && (
              <span
                className="block text-xs font-mono text-[var(--text-tertiary)] max-w-[200px] truncate"
                title={build?.commit ? `${build.tag} · commit ${build.commit}` : build?.tag}
              >
                {build?.label ?? client.version}
              </span>
            )}
          </Td>
        )}

        {!hidden.has('block') && (
          <Td label="Block" className="font-mono-nums whitespace-nowrap">
            <span className="block">{blockCellText(node)}</span>
            {/* One fixed second line: a separate "N behind" line came and went as at-tip
                nodes crossed 0 <-> 1-2 blocks on each push, resizing rows and shifting the table.
                Lag within AT_TIP_LAG (the sort's at-tip band) is propagation noise, not shown. */}
            <span
              className="block text-xs text-[var(--text-tertiary)]"
              title={
                blockAgeMs != null
                  ? 'Age of the reported block, from its recorded timestamp'
                  : 'Block age unmeasured: the reported height is outside the recent-blocks window'
              }
            >
              {behind != null && behind > AT_TIP_LAG && (
                <span className={behind > 100 ? 'text-[var(--critical)]' : 'text-[var(--warning)]'}>
                  {behind.toLocaleString()} behind ·{' '}
                </span>
              )}
              {blockAgeMs != null ? `${formatDurationHuman(blockAgeMs)} old` : '— age'}
            </span>
          </Td>
        )}

        {!hidden.has('committed') && (
          <Td label="Committed" className="font-mono-nums whitespace-nowrap stats-col-secondary">
            {(() => {
              const lag = committedLag(node);
              if (lag == null) return <Dash title="lastCommitted not reported by this node" />;
              const title = `Last committed #${node.lastCommitted?.number?.toLocaleString() ?? '—'}${
                node.lastCommitted?.round != null ? ` · round ${node.lastCommitted.round}` : ''
              }`;
              return <span title={title}>{lag}</span>;
            })()}
          </Td>
        )}

        {!hidden.has('peers') && (
          <Td label="Peers" className="font-mono-nums">
            {node.peers ?? <Dash title="Peer count not reported by this node" />}
          </Td>
        )}

        {!hidden.has('txpool') && (
          <Td label="Txpool" className="font-mono-nums whitespace-nowrap">
            {/* #1207: pending from ethstats/agent; queued only when the node's agent reports txpool_status. */}
            <span
              className="block"
              title={node.pending != null ? "Pending transactions in this node's txpool" : 'Pending not reported by this node'}
            >
              {node.pending != null ? node.pending.toLocaleString() : '—'}
            </span>
            <span
              className="block text-xs text-[var(--text-tertiary)]"
              title={
                node.queued != null
                  ? "Queued (future-nonce) transactions in this node's txpool"
                  : 'Queued unmeasured: the ethstats protocol reports pending only; queued comes from an agent heartbeat (txpool_status)'
              }
            >
              {node.queued != null ? `${node.queued.toLocaleString()} queued` : '— queued'}
            </span>
          </Td>
        )}

        {!hidden.has('latency') && (
          <Td label="Propagation" className="font-mono-nums text-[var(--text-tertiary)] whitespace-nowrap stats-col-secondary">
            <span className="block">
              {node.propagationMs != null
                ? node.propagationMs > 60000
                  ? '>60s' // beyond the view's plausibility bound — don't render raw hours
                  : `${(Math.max(0, node.propagationMs) / 1000).toFixed(1)}s`
                : '—'}
            </span>
            <span className="block text-xs" title={node.latencyMs != null ? 'RPC latency' : 'RPC latency not reported'}>
              {node.latencyMs != null ? `${node.latencyMs}ms RPC` : '— RPC'}
            </span>
          </Td>
        )}

        {!hidden.has('uptime') && (
          <Td label="Uptime" className="font-mono-nums whitespace-nowrap">
            {node.uptimePercent != null ? (
              <span title="Self-reported uptime">{node.uptimePercent}%</span>
            ) : (
              <Dash title="Uptime not reported by this node" />
            )}
            {lastReport && <span className="block text-xs text-[var(--text-tertiary)]">seen {lastReport}</span>}
          </Td>
        )}

        {!hidden.has('sealed') && (
          <Td label="Last sealed" className="font-mono-nums whitespace-nowrap stats-col-secondary">
            <LastSealedText lastSealed={lastSealed} nowMs={nowMs} />
          </Td>
        )}

        {!hidden.has('sync') && (
          <Td label="Sync" className="whitespace-nowrap font-mono-nums">
            {(() => {
              const flags = syncFlagsOf(node);
              const label = syncInfoLabel(flags);
              const title = syncInfoTitle(flags);
              return label
                ? <span title={title} className="text-xs text-[var(--text-secondary)]">{label}</span>
                : <Dash title={title} />;
            })()}
            {(() => {
              const cd = chaindataSize(node, nowMs);
              return (
                <>
                <span
                  className="block text-xs text-[var(--text-tertiary)]"
                  title={cd ? `${cd.source === 'reported' ? 'Reported by node (ethstats heartbeat)' : 'Measured whole datadir (node-side cache or SkyNet)'}${cd.at ? ` ${cd.at}` : ''}` : 'Chaindata size not available'}
                >
                  Chaindata {cd ? `${formatBytes(cd.bytes, 1)} ${cd.source === 'reported' ? '· reported' : '· measured'}` : '—'}
                </span>
                <span className="block text-xs text-[var(--text-tertiary)]" title="Size of the node's latest block">
                  Block {node.headBlock?.sizeBytes != null ? formatBytes(node.headBlock.sizeBytes, 1) : '—'}
                </span>
                </>
              );
            })()}
          </Td>
        )}

        {!hidden.has('flags') && (
          <Td label="Flags" className="whitespace-nowrap stats-row-flags">
            <FlagsCell node={node} verdict={verdict} role={role} lastReport={lastReport} />
          </Td>
        )}

      </tr>
      {expanded && (
        <tr id={expansionId} className="bg-[var(--bg-hover)]/40">
          <Td colSpan={columnCount} className="py-2 text-xs text-[var(--text-secondary)]">
            <dl className="grid grid-cols-2 sm:grid-cols-3 gap-x-6 gap-y-1.5">
              <div>
                <dt className="text-[var(--text-tertiary)]">Block hash</dt>
                <dd className="font-mono break-all">{node.blockHash ?? '—'}</dd>
              </div>
              <div>
                <dt className="text-[var(--text-tertiary)]">Client (raw)</dt>
                <dd className="font-mono break-all">{node.clientVersion ?? node.clientType ?? '—'}</dd>
              </div>
              <div>
                <dt className="text-[var(--text-tertiary)]">Gas price (this node, reported units)</dt>
                <dd>{node.gasPrice != null ? node.gasPrice.toLocaleString() : '—'}</dd>
              </div>
              <div>
                <dt className="text-[var(--text-tertiary)]">Location</dt>
                <dd>{geoParts.length > 0 ? geoParts.join(' · ') : '—'}</dd>
              </div>
              <div>
                <dt className="text-[var(--text-tertiary)]">Last report</dt>
                <dd>{lastReport ?? '—'}</dd>
              </div>
              {aliases.length > 0 && (
                <div>
                  <dt className="text-[var(--text-tertiary)]">Also seen as</dt>
                  <dd className="font-mono break-all">{aliases.join(', ')}</dd>
                </div>
              )}
              <div>
                <dt className="text-[var(--text-tertiary)]">Role</dt>
                <dd title={NODE_ROLE_TITLE[tableRole]}>{tableRole === 'unmeasured' ? 'Unmeasured' : NODE_ROLE_LABEL[tableRole]}</dd>
              </div>
              <div>
                <dt className="text-[var(--text-tertiary)]">IP (masked)</dt>
                <dd className="font-mono">{node.ip ?? '—'}</dd>
              </div>
              <div>
                <dt className="text-[var(--text-tertiary)]">Configured coinbase (full)</dt>
                <dd className="font-mono break-all">
                  {(() => {
                    const d = coinbaseDisplay(node);
                    if (d.state === 'configured') return d.address;
                    if (d.state === 'not_configured') return 'No coinbase configured (0x0000…0000 — no etherbase set)';
                    return '—';
                  })()}
                </dd>
              </div>
              {/* #942 part 1: the full role explanation for EVERY state (unlike
                  the compact Flags-column badge, which only renders for the
                  two previously-invisible middle states) — reusing the exact
                  same copy via nodeRoleCopy so the two never drift. */}
              <div>
                <dt className="text-[var(--text-tertiary)]">Validator role</dt>
                <dd>
                  {(() => {
                    const { badge, detail } = nodeRoleCopy(role, coinbaseDisplay(node));
                    return (
                      <>
                        <span>{badge}</span>
                        <details className="mt-0.5">
                          <summary className="cursor-pointer select-none text-[var(--text-tertiary)] underline decoration-dotted">
                            why?
                          </summary>
                          <p className="mt-1 text-[var(--text-tertiary)]">{detail}</p>
                        </details>
                      </>
                    );
                  })()}
                </dd>
              </div>
              {/* #942 part 3: operator registry lookup — never inferred as
                  ip:8545 (see lib/node-endpoints.ts). Pure client-side lookup,
                  no extra fetch: the registry is a committed TS module. */}
              {(['rpcHostPort', 'wsHostPort'] as const).map((field) => (
                <div key={field}>
                  <dt className="text-[var(--text-tertiary)]">{field === 'rpcHostPort' ? 'RPC endpoint' : 'WS endpoint'}</dt>
                  <dd className="font-mono break-all">
                    {(() => {
                      const resolved = node.chainId != null ? resolveNodeEndpoints(node.chainId, node.name) : null;
                      if (resolved?.state === 'recorded' && resolved.endpoints[field]) return resolved.endpoints[field];
                      const reason =
                        resolved == null
                          ? 'This node reported no chain id — the operator registry is keyed by chain id, so there is nothing to look up.'
                          : resolved.state === 'unmeasured'
                            ? resolved.reason
                            : `No ${field === 'rpcHostPort' ? 'RPC' : 'WS'} endpoint recorded in the operator registry for this node.`;
                      return (
                        <span className="text-[var(--text-tertiary)] italic">
                          Unmeasured
                          <details className="mt-0.5 not-italic">
                            <summary className="cursor-pointer select-none underline decoration-dotted">why?</summary>
                            <p className="mt-1">{reason}</p>
                          </details>
                        </span>
                      );
                    })()}
                  </dd>
                </div>
              ))}
            </dl>
          </Td>
        </tr>
      )}
    </>
  );
});

/**
 * #1213 — a seated/standby masternode from the chain's validator set that NO
 * monitored node reports as its coinbase. Rendered in the same table as the
 * nodes so the chain's masternode set is read in one place; every telemetry
 * cell is "—" because nothing measured it, and the row says so.
 */
function UnmonitoredMasternodeRow({
  address,
  role,
  explorerBaseUrl,
  lastSealed,
  nowMs,
  hidden,
}: {
  address: string;
  role: 'seated' | 'standby';
  explorerBaseUrl: string | null;
  lastSealed: { lastBlockNumber: number; lastBlockTs: string } | null;
  nowMs: number | null | undefined;
  hidden: ReadonlySet<string>;
}) {
  const why = `${NODE_ROLE_LABEL[role]} masternode ${address}: no monitored node reports this coinbase, so block, peers, txpool, propagation, client and uptime are unmeasured.`;
  const dash = <Dash title="Unmeasured: no monitored node reports this coinbase" />;
  return (
    <tr data-testid="unmonitored-masternode-row" className="bg-[var(--warning)]/5" title={why}>
      <Td className="stats-row-ctl text-[var(--text-tertiary)]">
        <span aria-hidden="true">·</span>
      </Td>
      <Td className="stats-row-ctl" />
      <Td className="stats-row-ctl" />
      <Td label="Node" className="stats-row-name max-w-[220px]">
        <span className="text-sm italic text-[var(--warning)]">No monitored node</span>
      </Td>
      {!hidden.has('role') && (
        <Td label="Role" className="whitespace-nowrap">
          <RoleChip role={role} />
        </Td>
      )}
      {!hidden.has('source') && <Td label="Source" className="stats-col-secondary">{dash}</Td>}
      {!hidden.has('coinbase') && (
        <Td label="Coinbase" className="whitespace-nowrap">
          <CoinbaseCell node={{ coinbase: address }} shareCount={0} explorerBaseUrl={explorerBaseUrl} />
        </Td>
      )}
      {!hidden.has('client') && <Td label="Client">{dash}</Td>}
      {!hidden.has('block') && <Td label="Block">{dash}</Td>}
      {!hidden.has('committed') && <Td label="Committed" className="stats-col-secondary">{dash}</Td>}
      {!hidden.has('peers') && <Td label="Peers">{dash}</Td>}
      {!hidden.has('txpool') && <Td label="Txpool">{dash}</Td>}
      {!hidden.has('latency') && <Td label="Propagation" className="stats-col-secondary">{dash}</Td>}
      {!hidden.has('uptime') && <Td label="Uptime">{dash}</Td>}
      {!hidden.has('sealed') && (
        <Td label="Last sealed" className="font-mono-nums whitespace-nowrap stats-col-secondary">
          <LastSealedText lastSealed={lastSealed} nowMs={nowMs} />
        </Td>
      )}
      {!hidden.has('sync') && <Td label="Sync" className="whitespace-nowrap font-mono-nums" />}
      {!hidden.has('flags') && <Td label="Flags" className="stats-row-flags" />}
    </tr>
  );
}

/**
 * #913 phase 1 de-duplication: chain-level facts that were identical on
 * every row (chainId, gasPrice median, country when uniform) move here —
 * stated once per chain group instead of repeated on every one of its
 * rows. Rendered directly above the first row of each chain's group.
 */
function ChainHeaderRow({
  chainId,
  nodesOnChain,
  latestProducer,
  columnCount,
  validatorSet,
  unmonitored,
}: {
  chainId: number;
  nodesOnChain: StatsNode[];
  latestProducer: string | null | undefined;
  columnCount: number;
  /** #1213: this chain's validator set (null = unmeasured) and its masternodes with no monitored node. */
  validatorSet: ValidatorSetCounts | null;
  unmonitored: readonly { role: 'seated' | 'standby' }[];
}) {
  const cfg = getChainConfig(chainId);
  const gasPrice = medianGasPrice(nodesOnChain);
  const country = uniformCountry(nodesOnChain);
  // #1213 (ex-ChainOperatorPanel): per-node txpools are views of one shared
  // mempool, so this is max/median over live reporters, never a sum.
  const tx: TxpoolSummary = txpoolSummary(nodesOnChain);
  const seatedTotal = validatorSet?.addresses?.length ?? 0;
  const standbyTotal = validatorSet?.standbyAddresses?.length ?? 0;
  const seatedMissing = unmonitored.filter((u) => u.role === 'seated').length;
  const standbyMissing = unmonitored.length - seatedMissing;

  return (
    <tr className="bg-[var(--bg-header)]/70">
      <td colSpan={columnCount} className="px-3 py-1.5 text-xs">
        <span className="inline-flex flex-wrap items-center gap-x-4 gap-y-1">
          <span className="font-medium text-[var(--text-primary)]">
            {cfg.name}{' '}
            <span className="text-[var(--text-tertiary)] font-normal">{`· chain ${chainId}`}</span>
          </span>
          <span className="text-[var(--text-tertiary)]">{nodesOnChain.length} nodes</span>
          {validatorSet && seatedTotal > 0 ? (
            <span
              className={seatedMissing > 0 ? 'text-[var(--warning)]' : 'text-[var(--text-secondary)]'}
              title={`Epoch ${validatorSet.epoch}: ${seatedTotal - seatedMissing} of ${seatedTotal} seated masternodes have a monitored node reporting that coinbase${
                standbyTotal > 0 ? `; ${standbyTotal - standbyMissing} of ${standbyTotal} standby` : ''
              }. Unmonitored masternodes are listed as rows below.`}
            >
              {`${seatedTotal - seatedMissing}/${seatedTotal} seated monitored${
                standbyTotal > 0 ? ` · ${standbyTotal - standbyMissing}/${standbyTotal} standby` : ''
              } · epoch ${validatorSet.epoch}`}
            </span>
          ) : (
            <span className="text-[var(--text-tertiary)]" title="Validator set unmeasured for this chain — no seated/standby roles can be shown">
              masternode set —
            </span>
          )}
          <span
            className="text-[var(--text-secondary)] font-mono-nums"
            title={`Txpool over ${tx.pendingReporting} of ${tx.nodes} live nodes reporting pending (${tx.queuedReporting} reporting queued). Max/median, never summed: each node's pool is a view of one shared mempool.`}
          >
            {`txpool pending max ${tx.pendingMax?.toLocaleString() ?? '—'} · median ${tx.pendingMedian?.toLocaleString() ?? '—'} · queued max ${tx.queuedMax?.toLocaleString() ?? '—'}`}
          </span>
          {/* #925 step 6: gas price moves to expansion-only — unitless and
              meaningless on private nets (same relocation ChainBoard's
              ChainFactsDisclosure already made for the chain board; this is
              the drill-in table's own header band). <details>, not title=,
              so the reason is reachable without a mouse. */}
          <details className="inline-block text-[var(--text-tertiary)]">
            <summary className="cursor-pointer list-none underline decoration-dotted">gas price</summary>
            <span className="ml-1">
              {gasPrice.measured
                ? `median ${gasPrice.value.toLocaleString()} — reported units, not converted`
                : `not reported — ${gasPrice.reason}`}
            </span>
          </details>
          {country.measured && (
            <span className="text-[var(--text-secondary)]">{country.value}</span>
          )}
          {latestProducer && (
            <span className="text-[var(--text-secondary)]" title={`Latest observed block producer on this chain: ${latestProducer}`}>
              Latest producer: <span className="font-mono">{truncateAddress(latestProducer)}</span>
            </span>
          )}
        </span>
      </td>
    </tr>
  );
}

/**
 * #925 step 4: the exceptions-first summary bar + "show all nodes" toggle.
 * Rendered only when the caller opts into `exceptionsFirst` (StatsPageContent
 * passes it in 'all' mode only). Always states the healthy count instead of
 * letting rows silently vanish (the "counted, not listed" contract), and
 * always distinguishes the three non-negotiable empty outcomes
 * (lib/stats-attention-filter.ts `attentionListDataState`) — an earned
 * all-clear, "nothing evaluable yet" with a named reason, or still loading —
 * rather than ever collapsing them into the same quiet blank space. The
 * `unmeasured` reason is rendered in an always-open `<details>` (readable
 * without a mouse — tap/keyboard, never `title=`), matching the convention
 * FleetVerdictPanel's own attention rows already use.
 */
function AttentionModeBar({
  result,
  dataState,
  dormantReasons,
  showAllNodes,
  onToggle,
}: {
  result: AttentionFilterResult;
  dataState: DataState;
  dormantReasons: ReturnType<typeof groupDormantReasons>;
  showAllNodes: boolean;
  onToggle: () => void;
}) {
  const { attentionNodes, healthyCount, syncingCount, dormantCount, totalCount } = result;
  const nodeWord = (n: number) => `node${n === 1 ? '' : 's'}`;
  // #954 R1 — syncing (behind, converging) is never an incident, so it never
  // appears in `attentionNodes`, but it also is not `healthyCount` (not yet
  // at head) — named on its own everywhere this bar states counts, so the
  // arithmetic on screen stays honest instead of silently rounding syncing
  // nodes into "at head".
  const syncingClause = syncingCount > 0 ? ` · ${syncingCount} syncing (converging, not an exception)` : '';
  const toggleLabel = showAllNodes
    ? 'Show only nodes needing attention'
    : `Show all ${totalCount} ${nodeWord(totalCount)}`;

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 border-b border-[var(--border-subtle)] text-sm">
      <div className="text-[var(--text-secondary)]">
        {showAllNodes ? (
          <span>
            Showing all {totalCount} {nodeWord(totalCount)} · {attentionNodes.length} need attention ·{' '}
            {healthyCount} at head
            {syncingClause}
            {dormantCount > 0 ? ` · ${dormantCount} not yet evaluated` : ''}
          </span>
        ) : attentionNodes.length > 0 ? (
          <span>
            {attentionNodes.length} of {totalCount} {nodeWord(totalCount)} need attention · {healthyCount} at head, not
            shown{syncingClause}
            {dormantCount > 0 ? ` · ${dormantCount} not yet evaluated, not shown` : ''}
          </span>
        ) : dataState.status === 'empty' ? (
          <span className="text-[var(--success)]">
            ✓ No nodes need attention — {healthyCount} of {totalCount} measured {nodeWord(totalCount)} at head
            {syncingClause}.
          </span>
        ) : dataState.status === 'unmeasured' ? (
          <details open>
            <summary className="cursor-pointer select-none text-[var(--text-tertiary)]">
              ? Nothing to show as an exception yet — that is not the same as all clear
            </summary>
            <p className="mt-1 text-xs text-[var(--text-tertiary)]">{dataState.reason}</p>
            {dormantReasons.length > 1 && (
              <ul className="mt-1 text-xs text-[var(--text-tertiary)] list-disc list-inside">
                {dormantReasons.map(r => (
                  <li key={r.reason}>
                    {r.count} {nodeWord(r.count)}: {r.reason}
                  </li>
                ))}
              </ul>
            )}
          </details>
        ) : (
          <span>Loading node verdicts…</span>
        )}
        {/* #955 R6 — this count never visibly reconciled with the fleet
            verdict's own "N nodes failing" above it (measured live: 15
            failing / 18 attention / 45 need attention, no stated
            relationship). Reachable without a mouse (<details>, not
            title=), rendered whenever there is something to reconcile. */}
        {attentionNodes.length > 0 && (
          <details className="mt-1">
            <summary className="cursor-pointer select-none text-xs text-[var(--text-tertiary)]">
              why does this differ from the fleet verdict above?
            </summary>
            <p className="mt-1 text-xs text-[var(--text-tertiary)]">
              This count is scoped to {showAllNodes ? 'every node currently shown in this table' : 'this table'} and
              includes every node not confirmed at head — failing, degraded, offline AND unmeasured — while the fleet
              verdict panel above only names nodes it has positively confirmed failing or degraded. Different scopes,
              not disagreeing counts.
            </p>
          </details>
        )}
      </div>
      {totalCount > 0 && (
        <button
          type="button"
          aria-pressed={showAllNodes}
          onClick={onToggle}
          className="inline-flex items-center px-2.5 py-1.5 rounded-xl text-[var(--accent-blue)] hover:bg-[var(--bg-hover)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-blue)] transition-colors"
        >
          {toggleLabel}
        </button>
      )}
    </div>
  );
}

interface ColumnDef {
  key: string;
  label: string;
  srOnlyLabel?: string;
}

const COLUMNS: ColumnDef[] = [
  { key: 'rownum', label: '#' },
  { key: 'pin', label: '', srOnlyLabel: 'Pin' },
  { key: 'expand', label: '', srOnlyLabel: 'Row details' },
  { key: 'node', label: 'Node' },
  { key: 'role', label: 'Role' },
  { key: 'source', label: 'Source' },
  { key: 'coinbase', label: 'Coinbase' },
  { key: 'client', label: 'Client' },
  { key: 'block', label: 'Block' },
  { key: 'committed', label: 'Committed' },
  { key: 'peers', label: 'Peers' },
  { key: 'txpool', label: 'Txpool' },
  { key: 'latency', label: 'Propagation' },
  { key: 'uptime', label: 'Uptime' },
  { key: 'sealed', label: 'Last sealed' },
  { key: 'sync', label: 'Sync' },
  { key: 'flags', label: 'Flags' },
];

const DEFAULT_PAGE_SIZE = 25;

/** #1148: headers that sort (column key -> sort key). */
const SORTABLE: Record<string, NodeSortKey> = {
  node: 'name',
  client: 'client',
  block: 'block',
  peers: 'peers',
  txpool: 'txpool',
  latency: 'latency',
  uptime: 'seen',
};

/** Offline rows sort after every live row of the same chain (rank offset > any NODE_ROLE_RANK). */
const OFFLINE_RANK_OFFSET = 10;

const QUICK_FILTERS: { key: NodeQuickFilter; label: string }[] = [
  { key: 'validators', label: 'Validators' },
  { key: 'followers', label: 'Full nodes' },
  { key: 'syncing', label: 'Syncing' },
  { key: 'offline', label: 'Offline' },
];

function FilterChip({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent-blue)] ${
        active
          ? 'border-[var(--accent-blue)] bg-[var(--accent-blue)]/15 text-[var(--accent-blue)]'
          : 'border-[var(--border-subtle)] bg-[var(--bg-input)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
      }`}
    >
      {children}
    </button>
  );
}

export default function StatsNodeTable({
  nodes,
  bestBlocks,
  latestProducers,
  chainVerdictContext,
  nodeBaselines,
  nodeAdvancements,
  pageSize = DEFAULT_PAGE_SIZE,
  listId = 'all',
  exceptionsFirst = false,
  observedProducersByChain,
  sealingWindowsByChain,
  nowMs,
  validatorSetsByChain,
  recentByChain,
}: StatsNodeTableProps) {
  // #942 part 1: per-chain lowercased producer-address Set, derived once
  // from the (optional) Measured<ObservedProducerSet> map — a plain Set is
  // all `deriveNodeRole` needs; the Measured<> wrapper's reason is only
  // relevant when nothing was observed at all, which resolves to the same
  // "no entry for this chain" -> `follower` default `deriveNodeRole` already
  // documents.
  const producerAddressesByChain = useMemo(() => {
    const map = new Map<number, ReadonlySet<string>>();
    if (!observedProducersByChain) return map;
    for (const [chainIdKey, measured] of Object.entries(observedProducersByChain)) {
      if (!measured.measured) continue;
      map.set(Number(chainIdKey), new Set(measured.value.producers.map((p) => p.miner)));
    }
    return map;
  }, [observedProducersByChain]);
  // #946 — per-chain lowercased-address -> last-produced-block map, from the
  // SAME `observedProducersByChain` fetch above (no second fetch): each
  // producer already carries `lastBlockNumber`/`lastBlockTs` from
  // lib/observed-chain-activity.ts's single query.
  const lastProducedByChain = useMemo(() => {
    const map = new Map<number, ReadonlyMap<string, { lastBlockNumber: number; lastBlockTs: string }>>();
    if (!observedProducersByChain) return map;
    for (const [chainIdKey, measured] of Object.entries(observedProducersByChain)) {
      if (!measured.measured) continue;
      const inner = new Map<string, { lastBlockNumber: number; lastBlockTs: string }>();
      for (const p of measured.value.producers) {
        if (p.lastBlockNumber != null && p.lastBlockTs != null) {
          inner.set(p.miner, { lastBlockNumber: p.lastBlockNumber, lastBlockTs: p.lastBlockTs });
        }
      }
      map.set(Number(chainIdKey), inner);
    }
    return map;
  }, [observedProducersByChain]);
  // #925 step 4: 'all' mode's exceptions-first filter. Reuses the exact same
  // per-row verdict resolution the Flags column already computes
  // (`resolveNodeVerdict`) — never a second definition of "needs attention".
  // Computed unconditionally (cheap: one pass over `nodes`) so the summary
  // bar's counts stay correct even while `showAllNodes` is true.
  const attentionResult = useMemo(
    () =>
      filterNodesNeedingAttention(nodes, (node) =>
        resolveNodeVerdict(node, nodeRowKey(node), chainVerdictContext, nodeBaselines, nodeAdvancements)
      ),
    [nodes, chainVerdictContext, nodeBaselines, nodeAdvancements]
  );
  const attentionDataState = useMemo(() => attentionListDataState(attentionResult), [attentionResult]);
  // Only meaningful to a viewer when attentionDataState is 'unmeasured' (see
  // AttentionModeBar), but cheap (one more O(n) pass over a ~80-row fleet) to
  // always have ready rather than conditionally skipping the memo.
  const dormantReasons = useMemo(
    () =>
      groupDormantReasons(nodes, (node) =>
        resolveNodeVerdict(node, nodeRowKey(node), chainVerdictContext, nodeBaselines, nodeAdvancements)
      ),
    [nodes, chainVerdictContext, nodeBaselines, nodeAdvancements]
  );

  // "Show all nodes" restores the full census on demand (the epic's own
  // migration-step name for this control). Defaults to false — exceptions-
  // first IS the default view. Irrelevant when `exceptionsFirst` is false
  // (every other caller keeps today's unfiltered behaviour unconditionally).
  const [showAllNodes, setShowAllNodes] = useState(false);

  // Reset the toggle back to its exceptions-first default whenever the
  // caller actually switches to a different logical list (a different chain
  // filter) — mirrors the same "a real identity change resets view state"
  // convention #872 established for pagination, so a user re-entering 'all'
  // mode from a chain drill-in always starts on the exceptions-first view
  // rather than silently inheriting whatever they left it on last time.
  const rawListIdRef = useRef(listId);
  useEffect(() => {
    if (rawListIdRef.current !== listId) {
      setShowAllNodes(false);
    }
    rawListIdRef.current = listId;
  }, [listId]);

  // The rows that actually reach the existing sort/group/paginate/flash
  // pipeline below — pre-filtered, never restructuring that pipeline itself
  // (the epic's own constraint: "same table component, pre-filtered rows").
  const effectiveNodes = exceptionsFirst && !showAllNodes ? attentionResult.attentionNodes : nodes;

  // #1148: viewer prefs — pinned rows first, then the chosen sort (default
  // blockNumber descending, nulls last — unchanged for a fresh viewer).
  const { prefs, togglePin, toggleColumn, setSort } = useNodeTablePrefs();
  const pinnedSet = useMemo(() => new Set(prefs.pinned), [prefs.pinned]);
  const hiddenSet = useMemo(() => new Set(prefs.hiddenColumns), [prefs.hiddenColumns]);
  const visibleColumns = useMemo(() => COLUMNS.filter(c => !hiddenSet.has(c.key)), [hiddenSet]);

  // #1213: one Role per row (validator set first, observed producers as the
  // fallback, else unmeasured), memoised by row key so the sort's rankOf and
  // the Role cell read the same value — never two classifications.
  const roleByKey = useMemo(() => {
    const map = new Map<string, NodeTableRole>();
    for (const n of nodes) {
      const set = n.chainId != null ? validatorSetsByChain?.[n.chainId] ?? null : null;
      const producers = n.chainId != null ? producerAddressesByChain.get(n.chainId) : undefined;
      map.set(nodeRowKey(n), nodeTableRole(n.coinbase, set, producers));
    }
    return map;
  }, [nodes, validatorSetsByChain, producerAddressesByChain]);

  // #1213 (ex-ChainOperatorPanel): seated/standby masternodes no node in the
  // FULL list reports — rendered as rows of their chain's group, grouped by
  // their role rank alongside the monitored masternodes.
  const unmonitoredByChain = useMemo(() => {
    const map = new Map<number, ReturnType<typeof unmonitoredMasternodes>>();
    for (const [chainIdKey, set] of Object.entries(validatorSetsByChain ?? {})) {
      const chainId = Number(chainIdKey);
      const rows = unmonitoredMasternodes(set, nodes.filter((n) => n.chainId === chainId));
      if (rows.length > 0) map.set(chainId, rows);
    }
    return map;
  }, [validatorSetsByChain, nodes]);

  // #1213: per-chain block number -> block timestamp from the recent-blocks
  // ticker (15 newest per chain), for the Block column's age.
  const blockTsByChain = useMemo(() => {
    const map = new Map<number, Map<number, number>>();
    for (const [chainIdKey, list] of Object.entries(recentByChain ?? {})) {
      const inner = new Map<number, number>();
      for (const b of list) {
        const t = b.blockTs ? Date.parse(b.blockTs) : NaN;
        if (Number.isFinite(t)) inner.set(b.number, t);
      }
      map.set(Number(chainIdKey), inner);
    }
    return map;
  }, [recentByChain]);

  // Search + quick-filter chips. Role for the Validators/Followers chips is
  // the same `roleByKey` the Role column and the sort's rankOf use.
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState<ReadonlySet<NodeQuickFilter>>(() => new Set());
  const toggleFilter = useCallback((f: NodeQuickFilter) => {
    setFilters((prev) => {
      const next = new Set(prev);
      if (next.has(f)) next.delete(f);
      else next.add(f);
      return next;
    });
  }, []);
  const syncModes = useMemo(() => syncModesOf(nodes), [nodes]);
  const filtered = useMemo(
    () => filterNodeRows(effectiveNodes, query, filters, (n) => roleByKey.get(nodeRowKey(n)) ?? 'unmeasured'),
    [effectiveNodes, query, filters, roleByKey]
  );
  const filterActive = query.trim() !== '' || filters.size > 0;

  // Offline rows collapse into a "Offline / stale (n)" section instead of
  // mixing with live nodes. Never collapsed in the exceptions-first view
  // (offline IS an exception there) or when the Offline chip is on.
  const [showStale, setShowStale] = useState(false);
  const staleCollapsible = !(exceptionsFirst && !showAllNodes) && !filters.has('offline');
  const staleCount = useMemo(() => filtered.reduce((c, n) => c + (n.active ? 0 : 1), 0), [filtered]);
  const visibleNodes = useMemo(
    () => (staleCollapsible && !showStale ? filtered.filter((n) => n.active) : filtered),
    [filtered, staleCollapsible, showStale]
  );

  const sorted = useMemo(() => {
    const rankOf = (n: StatsNode) =>
      NODE_ROLE_RANK[roleByKey.get(nodeRowKey(n)) ?? 'unmeasured'] + (n.active ? 0 : OFFLINE_RANK_OFFSET);
    return sortWithPins(visibleNodes, pinnedSet, nodeRowKey, prefs.sortKey, prefs.sortDir, rankOf);
  }, [visibleNodes, pinnedSet, prefs.sortKey, prefs.sortDir, roleByKey]);

  // #955 R6: the exceptions-only view (exceptionsFirst && !showAllNodes)
  // never paginates — measured live, 25/page while showing ~33 of 96 nodes
  // hid part of the exception set behind a page control, exactly backwards
  // for a list whose whole point is "here is everything that needs
  // attention". #872's clampPage/listIdentityChanged machinery below is
  // untouched — it still governs the "show all nodes" census path and any
  // single-chain drill-in (exceptionsFirst false) exactly as before; this
  // only changes how many rows render when the exceptions-only filter is
  // the active view, via `totalPages`/`pageNodes` below.
  const unpaginated = exceptionsFirst && !showAllNodes;

  // #768: paginate the node list so the DOM never grows unbounded (skipped
  // entirely in the unpaginated exceptions-only view above).
  const totalPages = unpaginated ? 1 : Math.max(1, Math.ceil(sorted.length / pageSize));
  const [page, setPage] = useState(1);

  // #872: reset to page 1 only when the *logical list* changes — the
  // selected chain filter, or the page size — never on `nodes` itself.
  // `nodes` (filteredNodes upstream) is a brand-new array reference on
  // every ~10s WS broadcast even when the same rows are being redelivered,
  // so keying the reset effect on it (the pre-fix behaviour) snapped the
  // page back to 1 on every routine telemetry push and made page 3+
  // unreachable. `listId` is a cheap, stable proxy for "is this actually a
  // different list": it changes exactly when the caller switches to a
  // different chain (a real identity change — different rows), and stays
  // put across telemetry refreshes of the same chain. The decision itself
  // (listIdentityChanged) deliberately excludes row count: a shrinking list
  // must land on the last valid page (the clamp effect below), not jump
  // back to page 1, so folding "count changed" into this key would fight
  // that behaviour.
  //
  // #925 step 4: `effectiveListId` folds `showAllNodes` into that same
  // identity signal — toggling "show all nodes" is exactly the same kind of
  // event as switching chains (the user deliberately swapped to a
  // DIFFERENT logical list, exceptions-only vs. full census), so it must
  // reset to page 1 too, never land on whatever page happened to be valid
  // for the other list. Organic shrink/growth of the SAME list (a node
  // entering or leaving the attention set on a routine WS push) does NOT
  // change `effectiveListId` and is handled below by the existing
  // `clampPage` effect exactly as it already handles any other row-count
  // change — no new logic needed for that half of the sharp edge.
  const effectiveListId = effectiveListIdentity(listId, exceptionsFirst, showAllNodes);
  const identityRef = useRef<ListIdentity>({ listId: effectiveListId, pageSize });
  useEffect(() => {
    const prev = identityRef.current;
    const next: ListIdentity = { listId: effectiveListId, pageSize };
    if (listIdentityChanged(prev, next)) {
      setPage(1);
    }
    identityRef.current = next;
  }, [effectiveListId, pageSize]);

  // #872: independent safety net — if the list shrank (fewer rows on this
  // chain, nodes dropping off between broadcasts, etc.) enough that the
  // current page no longer exists, clamp down to the last valid page
  // instead of stranding the user on an empty one. Keyed on `totalPages`
  // (already computed for the "Page X / Y" label — no extra cost) rather
  // than `sorted.length` directly; same thing, but this is the value that
  // actually bounds `page`. The functional updater reads the latest `page`
  // when applied, so this is correct regardless of effect ordering relative
  // to the reset effect above.
  useEffect(() => {
    setPage(p => clampPage(p, totalPages));
  }, [totalPages]);

  const pageNodes = useMemo(
    () => (unpaginated ? sorted : paginateNodes(sorted, page, pageSize)),
    [unpaginated, sorted, page, pageSize]
  );

  // RT-UI-2: diff this payload against the previous one to find rows whose
  // telemetry moved. `flashGen` bumps per row per change so the flash
  // elements remount and their one-shot CSS animations re-run even when the
  // same node changes in consecutive pushes. Mutating the refs during render
  // is deliberate and deterministic (React's "previous props" pattern).
  //
  // #925 step 4: diffed against `effectiveNodes` (the post-filter set),
  // never the raw `nodes` prop — a no-op change when `exceptionsFirst` is
  // off (effectiveNodes === nodes). With the filter active, a node that was
  // already present but hidden (healthy) and then starts needing attention
  // is, from this diff's point of view, "not present in prev" the moment it
  // becomes visible, so `diffChangedNodeKeys`' own "a node appearing for the
  // first time counts as changed" rule (see its doc comment) makes that
  // row's very first appearance flash in — exactly the moment a viewer
  // scanning the filtered list most needs their eye drawn to it.
  const prevRef = useRef<StatsNode[] | null>(null);
  const flashGenRef = useRef(new Map<string, number>());
  const changedKeys = diffChangedNodeKeys(prevRef.current, effectiveNodes);
  for (const key of changedKeys) {
    flashGenRef.current.set(key, (flashGenRef.current.get(key) ?? 0) + 1);
  }
  useEffect(() => {
    prevRef.current = effectiveNodes;
  }, [effectiveNodes]);

  // #913 phase 1: row expansion state, keyed on the same stable rowKey used
  // for React reconciliation (#879) — never on array index.
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set());
  const toggleExpanded = useCallback((key: string) => {
    setExpandedKeys(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  // #913 phase 1 de-duplication: chain-scoped aggregates (coinbase sharing,
  // gas price median, country uniformity) computed over the FULL node list
  // for each chain — not just the current page — so a shared-coinbase count
  // or a chain header's median stays correct even when the chain's nodes
  // span more than one page. Grouping is a true group-by (see
  // groupNodesByChain's doc comment): a chain's rows are not necessarily
  // adjacent in the globally blockNumber-sorted `sorted` array.
  const chainGroupsAll = useMemo(() => groupNodesByChain(sorted), [sorted]);
  const coinbaseCountsByChain = useMemo(() => {
    const map = new Map<number, Map<string, number>>();
    for (const g of chainGroupsAll) {
      if (g.chainId == null) continue;
      map.set(g.chainId, coinbaseShareCounts(g.nodes));
    }
    return map;
  }, [chainGroupsAll]);
  // #946 — lowercased-address share counts, one per chain (reuses
  // lib/stats-row.ts's own `coinbaseShareCountsByChain`, not a second
  // count): `resolveNodeSealingState` needs "how many live nodes carry
  // THIS lowercased address" to decide sealing vs ambiguous, and the
  // observed-producer addresses this compares against are always
  // lowercased.
  const coinbaseCountsLowerByChain = useMemo(() => coinbaseShareCountsByChain(sorted), [sorted]);
  const nodesByChain = useMemo(() => {
    const map = new Map<number, StatsNode[]>();
    for (const g of chainGroupsAll) {
      if (g.chainId == null) continue;
      map.set(g.chainId, g.nodes);
    }
    return map;
  }, [chainGroupsAll]);

  // Row numbers follow the flat, paginated order (unchanged from before the
  // grouping was introduced for rendering) — precomputed by rowKey so the
  // grouped render below can look each one up without re-deriving index
  // arithmetic per chain group.
  const rowNumberByKey = useMemo(() => {
    const map = new Map<string, number>();
    pageNodes.forEach((n, idx) => {
      map.set(nodeRowKey(n), (page - 1) * pageSize + idx + 1);
    });
    return map;
  }, [pageNodes, page, pageSize]);

  // Chain groups for the CURRENT page only — this is what actually renders.
  // A chain header band appears once per chain present on this page; if a
  // chain's rows are split across two pages the band simply appears again
  // on the next page (each page is independently a coherent view), which is
  // preferable to threading render state across pages for a rare edge case.
  const pageGroups = useMemo(() => groupNodesByChain(pageNodes), [pageNodes]);

  // #925 step 4: only when the filter actually removed every row (there IS
  // data, exceptions-first is active and not bypassed by "show all nodes")
  // does the generic "No nodes reporting" text get replaced by the
  // three-way honest empty-state message — a caller with no data at all
  // (attentionResult.totalCount === 0) still gets "No nodes reporting",
  // unchanged, exactly like every existing caller of this table today.
  const showingAttentionEmptyState =
    exceptionsFirst && !showAllNodes && attentionResult.totalCount > 0 && sorted.length === 0;

  return (
    <div className="overflow-x-auto">
      {exceptionsFirst && (
        <AttentionModeBar
          result={attentionResult}
          dataState={attentionDataState}
          dormantReasons={dormantReasons}
          showAllNodes={showAllNodes}
          onToggle={() => setShowAllNodes(v => !v)}
        />
      )}
      <div className="flex flex-wrap items-center gap-2 px-3 py-2 border-b border-[var(--border-subtle)]" role="search">
        <label className="relative flex-1 min-w-[180px] max-w-sm">
          <span className="sr-only">Search nodes by name, coinbase, client or sync mode</span>
          <Search className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-[var(--text-tertiary)]" aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search name, coinbase, client, sync…"
            className="w-full rounded-xl border border-[var(--border-input)] bg-[var(--bg-input)] pl-7 pr-2 py-1 text-xs text-[var(--text-primary)] placeholder:text-[var(--placeholder)] focus:outline-none focus:border-[var(--accent-blue)]"
          />
        </label>
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Quick filters">
          {QUICK_FILTERS.map((f) => (
            <FilterChip key={f.key} active={filters.has(f.key)} onClick={() => toggleFilter(f.key)}>
              {f.label}
            </FilterChip>
          ))}
          {syncModes.map((m) => (
            <FilterChip key={`sync:${m}`} active={filters.has(`sync:${m}`)} onClick={() => toggleFilter(`sync:${m}`)}>
              {m}
            </FilterChip>
          ))}
          {filterActive && (
            <button
              type="button"
              onClick={() => {
                setQuery('');
                setFilters(new Set());
              }}
              className="inline-flex items-center gap-0.5 text-xs text-[var(--text-tertiary)] hover:text-[var(--text-primary)] px-1"
            >
              <X className="w-3 h-3" aria-hidden="true" />
              Clear
            </button>
          )}
        </div>
        {staleCollapsible && staleCount > 0 && (
          <button
            type="button"
            aria-pressed={showStale}
            onClick={() => setShowStale((v) => !v)}
            title="Nodes that have not reported within the freshness window. Offline entries for a coinbase that also has a live node are already folded into that node's row."
            className="inline-flex items-center gap-1 rounded-full border border-dashed border-[var(--border-subtle)] px-2.5 py-0.5 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent-blue)]"
          >
            <ChevronDown className={`w-3 h-3 transition-transform${showStale ? '' : ' -rotate-90'}`} aria-hidden="true" />
            {`Offline / stale (${staleCount})`}
          </button>
        )}
        <span className="text-xs text-[var(--text-tertiary)] ml-auto" aria-live="polite">
          {`${sorted.length} of ${effectiveNodes.length} nodes`}
        </span>
      <details className="relative">
        <summary className="inline-flex items-center gap-1.5 cursor-pointer list-none text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
          <Columns3 className="w-3.5 h-3.5" aria-hidden="true" />
          Columns
        </summary>
        <div
          role="group"
          aria-label="Visible columns"
          className="absolute right-0 top-full z-20 mt-1 flex flex-col gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-2 text-xs shadow-[var(--shadow-md)]"
        >
          {HIDEABLE_COLUMNS.map(key => (
            <label key={key} className="inline-flex items-center gap-2 text-[var(--text-secondary)]">
              <input
                type="checkbox"
                checked={!hiddenSet.has(key)}
                onChange={() => toggleColumn(key)}
              />
              {COLUMNS.find(c => c.key === key)?.label ?? key}
            </label>
          ))}
        </div>
      </details>
      </div>
      <table className="stats-node-table w-full text-sm tracking-[-0.15px]">
        <caption className="sr-only">Network nodes — role, coinbase, block, peers, txpool, propagation, uptime, last sealed block and status per node; masternodes without a monitored node are listed as rows</caption>
        <thead className="sticky top-0 bg-[var(--bg-header)] z-10">
          <tr className="border-b border-[var(--border-subtle)]">
            {visibleColumns.map(col => {
              const sk = SORTABLE[col.key];
              const active = sk != null && prefs.sortKey === sk;
              return (
                <th
                  key={col.key}
                  scope="col"
                  aria-sort={active ? (prefs.sortDir === 'asc' ? 'ascending' : 'descending') : undefined}
                  className="px-3 py-2 text-left text-xs font-medium text-[var(--text-secondary)] whitespace-nowrap"
                >
                  {sk ? (
                    <button
                      type="button"
                      onClick={() => setSort(sk)}
                      aria-label={`Sort by ${col.label}${active ? ` (${prefs.sortDir === 'asc' ? 'ascending' : 'descending'})` : ''}`}
                      className="inline-flex items-center gap-1 hover:text-[var(--text-primary)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent-blue)]"
                    >
                      {col.label}
                      {active &&
                        (prefs.sortDir === 'asc' ? (
                          <ArrowUp className="w-3 h-3" aria-hidden="true" />
                        ) : (
                          <ArrowDown className="w-3 h-3" aria-hidden="true" />
                        ))}
                    </button>
                  ) : col.srOnlyLabel ? (
                    <span className="sr-only">{col.srOnlyLabel}</span>
                  ) : (
                    col.label
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody className="divide-y divide-[var(--border-subtle)]">
          {sorted.length === 0 && (
            <tr>
              <td colSpan={visibleColumns.length} className="px-4 py-8 text-center text-[var(--text-tertiary)]">
                {showingAttentionEmptyState
                  ? // The AttentionModeBar above already states which of the
                    // three outcomes this is (all-clear / not-evaluable /
                    // loading) with its own reason — this row must not
                    // repeat (or contradict) that with a second, generic
                    // "No nodes reporting" that reads as "the fleet is
                    // empty" when it is actually "nothing needs attention".
                    'See the summary above — every node was accounted for as healthy, unmeasured, or hidden by the filter.'
                  : filterActive && effectiveNodes.length > 0
                    ? `No nodes match${query.trim() ? ` “${query.trim()}”` : ' the selected filters'}`
                    : staleCollapsible && staleCount > 0 && effectiveNodes.length > 0
                      ? `No live nodes — ${staleCount} offline / stale hidden above`
                      : 'No nodes reporting'}
              </td>
            </tr>
          )}
          {pageGroups.map(group => {
            const chainId = group.chainId;
            const extras = chainId != null ? unmonitoredByChain.get(chainId) ?? [] : [];
            const explorerBaseUrl = chainId != null ? getChainConfig(chainId).explorerBaseUrl : null;
            const rows = interleaveByRank(
              group.nodes,
              (n) => (pinnedSet.has(nodeRowKey(n)) ? -1 : NODE_ROLE_RANK[roleByKey.get(nodeRowKey(n)) ?? 'unmeasured']),
              extras.map((e) => ({ rank: NODE_ROLE_RANK[e.role], item: e })),
              page === totalPages
            );
            const firstStaleIdx = rows.findIndex((r) => r.kind === 'node' && !r.item.active);
            return (
            <Fragment key={`chain-${chainId ?? 'none'}`}>
              {chainId != null && (
                <ChainHeaderRow
                  chainId={chainId}
                  nodesOnChain={nodesByChain.get(chainId) ?? group.nodes}
                  latestProducer={latestProducers?.[chainId]}
                  columnCount={visibleColumns.length}
                  validatorSet={validatorSetsByChain?.[chainId] ?? null}
                  unmonitored={extras}
                />
              )}
              {rows.map((row, idx) => {
                const staleDivider =
                  idx === firstStaleIdx ? (
                    <tr key={`stale-${chainId ?? 'none'}`} className="bg-[var(--bg-hover)]/60">
                      <td colSpan={visibleColumns.length} className="px-3 py-1 text-xs text-[var(--text-tertiary)]">
                        Offline / stale — not reported within the freshness window
                      </td>
                    </tr>
                  ) : null;
                if (row.kind === 'extra') {
                  const { address, role } = row.item;
                  return (
                    <UnmonitoredMasternodeRow
                      key={`unmonitored-${chainId}-${address}`}
                      address={address}
                      role={role}
                      explorerBaseUrl={explorerBaseUrl}
                      lastSealed={chainId != null ? lastProducedByChain.get(chainId)?.get(address) ?? null : null}
                      nowMs={nowMs}
                      hidden={hiddenSet}
                    />
                  );
                }
                const node = row.item;
                const chainBest = node.chainId != null ? bestBlocks[node.chainId] : undefined;
                const bestBlocksBehind =
                  chainBest != null && node.blockNumber != null
                    ? Math.max(0, chainBest - node.blockNumber)
                    : null;
                const rowKey = nodeRowKey(node);
                const flashGen = flashGenRef.current.get(rowKey) ?? 0;
                const flashing = changedKeys.has(rowKey);
                const rowNumber = rowNumberByKey.get(rowKey) ?? 0;
                const shareCount =
                  node.chainId != null
                    ? coinbaseCountsByChain.get(node.chainId)?.get(node.coinbase ?? '') ?? 0
                    : 0;
                const producer = node.chainId != null ? latestProducers?.[node.chainId] : null;
                const verdict = resolveNodeVerdict(node, rowKey, chainVerdictContext, nodeBaselines, nodeAdvancements);
                const sealingState = resolveNodeSealingState(
                  node,
                  sealingWindowsByChain,
                  lastProducedByChain,
                  coinbaseCountsLowerByChain,
                  nowMs
                );
                const blockTs =
                  node.chainId != null && node.blockNumber != null
                    ? blockTsByChain.get(node.chainId)?.get(node.blockNumber)
                    : undefined;
                const coinbaseLower = normAddr(node.coinbase);
                return (
                  <Fragment key={rowKey}>
                  {staleDivider}
                  {/* #879: the row's identity is `rowKey` (nodeRowKey — stable,
                      chainId-disambiguated) alone. It must never incorporate
                      `flashGen` or anything else that changes on routine
                      telemetry pushes — see the doc comment on NodeTableRow for
                      why that was the actual root cause of the reported flicker. */}
                  <NodeTableRow
                    key={rowKey}
                    node={node}
                    // #933: resolveDisplayBehind reconciles this against the
                    // verdict badge instead of two independently-computed
                    // numbers ever disagreeing — see its own doc comment.
                    behind={resolveDisplayBehind(bestBlocksBehind, verdict)}
                    blockAgeMs={blockTs != null && nowMs != null ? Math.max(0, nowMs - blockTs) : null}
                    rowNumber={rowNumber}
                    flashing={flashing}
                    flashGen={flashGen}
                    coinbaseShareCount={shareCount}
                    isLatestProducerMatch={matchesLatestProducer(node, producer)}
                    expanded={expandedKeys.has(rowKey)}
                    onToggleExpand={toggleExpanded}
                    rowKey={rowKey}
                    columnCount={visibleColumns.length}
                    verdict={verdict}
                    producerAddresses={node.chainId != null ? producerAddressesByChain.get(node.chainId) : undefined}
                    sealingState={sealingState}
                    hidden={hiddenSet}
                    pinned={pinnedSet.has(rowKey)}
                    onTogglePin={togglePin}
                    tableRole={roleByKey.get(rowKey) ?? 'unmeasured'}
                    lastSealed={
                      node.chainId != null && coinbaseLower
                        ? lastProducedByChain.get(node.chainId)?.get(coinbaseLower) ?? null
                        : null
                    }
                    nowMs={nowMs}
                  />
                  </Fragment>
                );
              })}
            </Fragment>
            );
          })}
        </tbody>
      </table>

      {/* #768: pagination controls — only render when multiple pages exist.
          #955 R6: `totalPages` is forced to 1 in the unpaginated
          exceptions-only view above, so this naturally never renders there
          without a second condition. */}
      {totalPages > 1 && (
        <div className="flex items-center justify-between px-3 py-2 border-t border-[var(--border-subtle)] text-sm">
          <span className="text-[var(--text-tertiary)]">
            {(page - 1) * pageSize + 1}–{Math.min(page * pageSize, sorted.length)} of {sorted.length} nodes
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setPage(p => Math.max(1, p - 1))}
              disabled={page <= 1}
              aria-label="Previous page"
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              <ChevronLeft className="w-4 h-4" aria-hidden="true" />
              Prev
            </button>
            <span className="text-[var(--text-secondary)] font-mono-nums" aria-live="polite">
              Page {page} / {totalPages}
            </span>
            <button
              type="button"
              onClick={() => setPage(p => Math.min(totalPages, p + 1))}
              disabled={page >= totalPages}
              aria-label="Next page"
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              Next
              <ChevronRight className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
