'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Check, X, HelpCircle } from 'lucide-react';
import type { StatsNode } from '@/lib/hooks/useWebSocket';
import { parseClient } from '@/lib/clients';
import { diffChangedNodeKeys, nodeRowKey } from '@/lib/stats-freshness';
import { getChainConfig, listChains } from '@/lib/chains';
import { deriveNodeSource, nodeSourceInfo } from '@/lib/node-source';

export interface StatsNodeTableProps {
  nodes: StatsNode[];
  /** Per-chainId best block; 'behind' is measured against the node's own chain. */
  bestBlocks: Record<number, number>;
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
}

/** Pure helper: slice a sorted list into a page window. */
export function paginateNodes<T>(items: T[], page: number, pageSize: number): T[] {
  if (pageSize <= 0) return items;
  const start = (page - 1) * pageSize;
  return items.slice(start, start + pageSize);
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

function networkLabel(node: StatsNode): string {
  // Per operator request: the Network column shows the bare chain id only.
  return node.chainId != null ? String(node.chainId) : '—';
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
 * Per-row tick/cross/question indicator for the Network column (#869).
 * Never colour-only: each state also carries a distinct glyph shape and an
 * accessible label/title describing the actual comparison.
 */
function NetworkConsistencyBadge({ node }: { node: StatsNode }) {
  const state = networkConsistency(node);

  if (state === 'consistent') {
    const label = `Network consistent: "${node.network}" matches chain id ${node.chainId}`;
    return (
      <span role="img" aria-label={label} title={label}>
        <Check className="w-3.5 h-3.5 text-[var(--success)]" aria-hidden="true" />
      </span>
    );
  }

  if (state === 'mismatched') {
    const expected = getChainConfig(node.chainId as number).network;
    const label = `Network mismatch: node reports "${node.network ?? '—'}" but chain id ${node.chainId} expects "${expected}"`;
    return (
      <span role="img" aria-label={label} title={label}>
        <X className="w-3.5 h-3.5 text-[var(--critical)]" aria-hidden="true" />
      </span>
    );
  }

  const label =
    node.chainId == null
      ? 'Network unknown: node reported no chain id'
      : `Chain id ${node.chainId} is not in the registry — dynamically admitted (#826), not necessarily wrong`;
  return (
    <span role="img" aria-label={label} title={label}>
      <HelpCircle className="w-3.5 h-3.5 text-[var(--text-tertiary)]" aria-hidden="true" />
    </span>
  );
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

interface NodeTableRowProps {
  node: StatsNode;
  behind: number | null;
  rowNumber: number;
  flashing: boolean;
  flashGen: number;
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
 */
function NodeTableRow({ node, behind, rowNumber, flashing, flashGen }: NodeTableRowProps) {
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

  return (
    <tr
      ref={rowRef}
      className={`hover:bg-[var(--bg-hover)] transition-colors${flashing ? ' animate-node-row-flash' : ''}`}
    >
      <td className="px-3 py-1.5 text-[var(--text-tertiary)] font-mono-nums">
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
      </td>
      <td
        className="px-3 py-1.5 text-base font-medium text-[var(--text-primary)] max-w-[220px] truncate"
        title={node.name}
      >
        {node.name}
      </td>
      <td className="px-3 py-1.5 whitespace-nowrap">
        {node.mining ? (
          <span className="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium bg-[var(--success)]/15 text-[var(--success)]">
            Miner
          </span>
        ) : (
          <span className="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium bg-[var(--bg-hover)] text-[var(--text-tertiary)]">
            Follower
          </span>
        )}
      </td>
      <td className="px-3 py-1.5 whitespace-nowrap">
        <NodeSourceBadge node={node} />
      </td>
      <td
        className="px-3 py-1.5 whitespace-nowrap"
        title={node.clientVersion ?? node.clientType ?? undefined}
      >
        {(() => {
          const c = parseClient(node.clientVersion, node.clientType);
          return (
            <>
              <span className="text-sm font-medium text-[var(--text-primary)]">
                {c.name}
              </span>
              {c.version && (
                <span className="block text-xs font-mono text-[var(--text-tertiary)] max-w-[160px] truncate">
                  {c.version}
                </span>
              )}
            </>
          );
        })()}
      </td>
      <td className="px-3 py-1.5 text-[var(--text-secondary)] whitespace-nowrap">
        <span className="inline-flex items-center gap-1.5">
          <NetworkConsistencyBadge node={node} />
          {networkLabel(node)}
        </span>
      </td>
      <td className="px-3 py-1.5 font-mono text-sm text-[var(--text-secondary)] whitespace-nowrap">
        {node.ip ?? '—'}
      </td>
      <td
        className="px-3 py-1.5 font-mono-nums"
        title={node.blockHash ? `Self-reported tip: ${node.blockHash}` : undefined}
      >
        {node.blockNumber != null ? node.blockNumber.toLocaleString() : '—'}
      </td>
      <td className="px-3 py-1.5 font-mono-nums">
        {behind == null ? (
          <span className="text-[var(--text-tertiary)]">—</span>
        ) : behind === 0 ? (
          <span className="text-[var(--success)]">0</span>
        ) : (
          <span className={behind > 100 ? 'text-[var(--critical)]' : 'text-[var(--warning)]'}>
            {behind.toLocaleString()}
          </span>
        )}
      </td>
      <td className="px-3 py-1.5 font-mono-nums">{node.peers ?? '—'}</td>
      <td className="px-3 py-1.5 font-mono-nums">{node.pending ?? '—'}</td>
      <td
        className="px-3 py-1.5 font-mono text-sm text-[var(--text-secondary)] whitespace-nowrap"
        title={node.coinbase ?? undefined}
      >
        {node.coinbase ? truncateAddress(node.coinbase) : '—'}
      </td>
      <td className="px-3 py-1.5 font-mono-nums text-[var(--text-tertiary)]">
        {node.latencyMs != null ? `${node.latencyMs}ms` : '—'}
      </td>
      <td className="px-3 py-1.5 font-mono-nums text-[var(--text-tertiary)]">
        {node.propagationMs != null
          ? node.propagationMs > 60000
            ? '>60s' // beyond the view's plausibility bound — don't render raw hours
            : `${(Math.max(0, node.propagationMs) / 1000).toFixed(1)}s`
          : '—'}
      </td>
      <td className="px-3 py-1.5 font-mono-nums text-[var(--text-tertiary)]">
        {/* #609: self-reported uptime is meaningless on a dead node
            (live fleet read 100% on ○ Offline rows) — show — instead */}
        {node.active && node.uptimePercent != null ? `${node.uptimePercent}%` : '—'}
      </td>
      <td className="px-3 py-1.5 whitespace-nowrap">
        {!node.active ? (
          <span className="text-[var(--critical)]">○ Offline</span>
        ) : node.syncing ? (
          <span className="text-[var(--warning)]">◐ Syncing</span>
        ) : (
          <span className="text-[var(--success)]">● Active</span>
        )}
      </td>
      <td className="px-3 py-1.5 font-mono-nums whitespace-nowrap">
        {node.lastCommitted && node.lastCommitted.number != null ? (
          <>
            #{node.lastCommitted.number.toLocaleString()}{' '}
            <span className="text-[var(--text-tertiary)]">
              r{node.lastCommitted.round ?? '—'}
            </span>
          </>
        ) : (
          <span className="text-[var(--text-tertiary)]">—</span>
        )}
      </td>
    </tr>
  );
}

const COLUMNS = [
  '#',
  'Node',
  'Role',
  'Source',
  'Client',
  'Network',
  'IP',
  'Block',
  'Behind',
  'Peers',
  'Pending',
  'Miner',
  'Latency',
  'Propagation',
  'Uptime',
  'Status',
  'Last Committed',
] as const;

const DEFAULT_PAGE_SIZE = 25;

export default function StatsNodeTable({ nodes, bestBlocks, pageSize = DEFAULT_PAGE_SIZE, listId = 'all' }: StatsNodeTableProps) {
  // Default sort: blockNumber descending, nulls last.
  const sorted = useMemo(
    () =>
      [...nodes].sort((a, b) => {
        if (a.blockNumber == null && b.blockNumber == null) return 0;
        if (a.blockNumber == null) return 1;
        if (b.blockNumber == null) return -1;
        return b.blockNumber - a.blockNumber;
      }),
    [nodes]
  );

  // #768: paginate the node list so the DOM never grows unbounded.
  const totalPages = Math.max(1, Math.ceil(sorted.length / pageSize));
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
  const identityRef = useRef<ListIdentity>({ listId, pageSize });
  useEffect(() => {
    const prev = identityRef.current;
    const next: ListIdentity = { listId, pageSize };
    if (listIdentityChanged(prev, next)) {
      setPage(1);
    }
    identityRef.current = next;
  }, [listId, pageSize]);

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

  const pageNodes = useMemo(() => paginateNodes(sorted, page, pageSize), [sorted, page, pageSize]);

  // RT-UI-2: diff this payload against the previous one to find rows whose
  // telemetry moved. `flashGen` bumps per row per change so the flash
  // elements remount and their one-shot CSS animations re-run even when the
  // same node changes in consecutive pushes. Mutating the refs during render
  // is deliberate and deterministic (React's "previous props" pattern).
  const prevRef = useRef<StatsNode[] | null>(null);
  const flashGenRef = useRef(new Map<string, number>());
  const changedKeys = diffChangedNodeKeys(prevRef.current, nodes);
  for (const key of changedKeys) {
    flashGenRef.current.set(key, (flashGenRef.current.get(key) ?? 0) + 1);
  }
  useEffect(() => {
    prevRef.current = nodes;
  }, [nodes]);

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm tracking-[-0.15px]">
        <caption className="sr-only">Network nodes — block, peer, latency and consensus status per node</caption>
        <thead className="sticky top-0 bg-[var(--bg-header)] z-10">
          <tr className="border-b border-[var(--border-subtle)]">
            {COLUMNS.map(h => (
              <th
                key={h}
                scope="col"
                className="px-3 py-2 text-left text-xs font-medium text-[var(--text-secondary)] whitespace-nowrap"
              >
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-[var(--border-subtle)]">
          {sorted.length === 0 && (
            <tr>
              <td colSpan={COLUMNS.length} className="px-4 py-8 text-center text-[var(--text-tertiary)]">
                No nodes reporting
              </td>
            </tr>
          )}
          {pageNodes.map((node, idx) => {
            const chainBest = node.chainId != null ? bestBlocks[node.chainId] : undefined;
            const behind =
              chainBest != null && node.blockNumber != null
                ? Math.max(0, chainBest - node.blockNumber)
                : null;
            const rowKey = nodeRowKey(node);
            const flashGen = flashGenRef.current.get(rowKey) ?? 0;
            const flashing = changedKeys.has(rowKey);
            const rowNumber = (page - 1) * pageSize + idx + 1;
            return (
              // #879: the row's identity is `rowKey` (nodeRowKey — stable,
              // chainId-disambiguated) alone. It must never incorporate
              // `flashGen` or anything else that changes on routine
              // telemetry pushes — see the doc comment on NodeTableRow for
              // why that was the actual root cause of the reported flicker.
              <NodeTableRow
                key={rowKey}
                node={node}
                behind={behind}
                rowNumber={rowNumber}
                flashing={flashing}
                flashGen={flashGen}
              />
            );
          })}
        </tbody>
      </table>

      {/* #768: pagination controls — only render when multiple pages exist. */}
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
