'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, Copy, ExternalLink } from 'lucide-react';
import type { StatsNetworkSummary, StatsRecentBlock } from '@/lib/hooks/useWebSocket';
import { copyToClipboard } from '@/lib/ui-utils';
import { chainIdentity } from '@/lib/chain-identity';
import {
  fleetChainIds,
  computeSeenLag,
  producerChip,
  blockExplorerLink,
  explorerBaseUrl,
  explorerHost,
  formatUtcClock,
  type ProducerChip,
} from '@/lib/recent-blocks';

export interface RecentBlocksProps {
  /** Per-chain 15-block window, keyed by chain id (the WS `blocks.recent`
   *  payload). `null` only until the first `blocks` broadcast arrives — the
   *  SSR snapshot carries no blocks data at all. */
  recentByChain: Record<string, StatsRecentBlock[]> | null;
  /** Live network summaries (`nodes.network`) — supplies `blocksFresh` for
   *  the stale-vs-loading distinction and the fleet-mode chain-id set. */
  networks: StatsNetworkSummary[];
  selected: number | 'all';
  /**
   * #916 §5.1 Producer correlation chip: per-chain, lower-cased coinbase ->
   * share-count map (`lib/stats-row.ts` `coinbaseShareCountsByChain`).
   * Optional — omitted means no chip renders anywhere (never fabricated).
   */
  coinbasesByChain?: Record<number, Record<string, number>>;
  /** Fleet-mode Network cell is also the entry point into chain mode
   *  (design doc §5.2) — wired to the same handler as the network selector. */
  onSelectNetwork?: (chainId: number) => void;
}

function truncateMiddle(value: string, start: number, end: number): string {
  if (value.length <= start + end + 1) return value;
  return `${value.slice(0, start)}…${value.slice(-end)}`;
}

/** Ticking age label: seconds under a minute, then m s, then h m. */
export function formatAge(ageSec: number): string {
  const s = Math.max(0, Math.floor(ageSec));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

/** `blockTs` preferred, `firstSeenAt` fallback — the same precedence the
 *  panel has always used for "when did this block happen". */
function ageSourceMs(blockTs: string | null, firstSeenAt: string | null): number | null {
  const seen = blockTs ?? firstSeenAt;
  if (!seen) return null;
  const ms = new Date(seen).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function ageOrUtcText(blockTs: string | null, firstSeenAt: string | null, now: number, showUtc: boolean): string {
  const ms = ageSourceMs(blockTs, firstSeenAt);
  if (ms == null) return '—';
  if (showUtc) return formatUtcClock(ms);
  const ageSec = (now - ms) / 1000;
  return Number.isFinite(ageSec) ? formatAge(ageSec) : '—';
}

/**
 * One-shot value flash (§2.1.6/§9 step 4): a brief background wash on the
 * Block cell whenever the observed hash changes since the previous render —
 * "a block's *identity* changed here", distinct from the Age cell ticking
 * every second. Same pattern as StatsNodeTable's row-level flash (#879):
 * refs mutated deterministically during render, the actual DOM class
 * toggle deferred to a `useEffect` keyed on a generation counter so the
 * component's own key never has to change (no remount, no reconciliation
 * churn). `prefers-reduced-motion: reduce` collapses the CSS animation to
 * ~0ms globally (app/globals.css).
 */
function FlashOnHashChange({ hash, children }: { hash: string | null; children: ReactNode }) {
  const spanRef = useRef<HTMLSpanElement | null>(null);
  const prevHashRef = useRef<string | null | undefined>(undefined);
  const genRef = useRef(0);

  if (prevHashRef.current !== undefined && prevHashRef.current !== hash) {
    genRef.current += 1;
  }
  prevHashRef.current = hash;
  const gen = genRef.current;

  useEffect(() => {
    if (gen === 0) return;
    const el = spanRef.current;
    if (!el) return;
    el.classList.remove('animate-block-cell-flash');
    void el.offsetWidth; // force reflow so the re-added class restarts the keyframe
    el.classList.add('animate-block-cell-flash');
  }, [gen]);

  return <span ref={spanRef}>{children}</span>;
}

/**
 * Block-number cell: the number itself, explorer-linked ONLY when
 * `getChainConfig(chainId).explorerBaseUrl` exists (never fabricated — 7 of
 * 9 fresh chains render plain text), plus a copy-hash affordance that is
 * absent whenever the hash itself is absent (§6.5 — the number is never
 * null, but there is nothing to copy without a hash).
 */
function BlockNumberCell({ chainId, block }: { chainId: number; block: StatsRecentBlock }) {
  const [copied, setCopied] = useState(false);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
    },
    []
  );

  const link = blockExplorerLink(chainId, block.number);
  const numberText = `#${block.number.toLocaleString('en-US')}`;
  const hashTitle = block.hash ?? 'Hash not reported by telemetry.';

  return (
    <span className="inline-flex items-center gap-1">
      <FlashOnHashChange hash={block.hash}>
        {link.href ? (
          <a
            href={link.href}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={link.ariaLabel ?? undefined}
            title={hashTitle}
            className="inline-flex items-center gap-0.5 font-mono-nums font-medium text-[var(--text-primary)] hover:text-[var(--accent-blue)]"
          >
            {numberText}
            <ExternalLink className="w-3 h-3" aria-hidden="true" />
          </a>
        ) : (
          <span title={hashTitle} className="font-mono-nums font-medium text-[var(--text-primary)]">
            {numberText}
          </span>
        )}
      </FlashOnHashChange>
      {block.hash && (
        <button
          type="button"
          onClick={async () => {
            const ok = await copyToClipboard(block.hash!);
            if (ok) {
              setCopied(true);
              if (timeoutRef.current) clearTimeout(timeoutRef.current);
              timeoutRef.current = setTimeout(() => setCopied(false), 1500);
            }
          }}
          aria-label={`Copy block ${block.number} hash`}
          title={copied ? 'Copied' : 'Copy full hash'}
          className="inline-flex items-center text-[var(--text-tertiary)] hover:text-[var(--text-primary)]"
        >
          <Copy className="w-4 h-4" aria-hidden="true" />
        </button>
      )}
    </span>
  );
}

/**
 * Producer cell content: same truncation format as the node table's
 * coinbase (`0x1234…5678`) so the two are visually correlatable, plus the
 * `×N` correlation chip (§5.1/§6.6) and a copy affordance. Never a node
 * name — see lib/recent-blocks.ts producerChip's doc comment.
 */
function ProducerValue({ miner, chip }: { miner: string; chip: ProducerChip }) {
  const [copied, setCopied] = useState(false);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
    },
    []
  );

  return (
    <span className="inline-flex items-center gap-1">
      <span className="font-mono text-xs text-[var(--text-secondary)]" title={miner}>
        {truncateMiddle(miner, 6, 4)}
      </span>
      {chip.label && (
        <span
          title={chip.title ?? undefined}
          className="inline-flex items-center rounded-full px-1.5 py-0.5 text-xs font-medium bg-[var(--bg-hover)] text-[var(--text-tertiary)]"
        >
          {chip.label}
        </span>
      )}
      <button
        type="button"
        onClick={async () => {
          const ok = await copyToClipboard(miner);
          if (ok) {
            setCopied(true);
            if (timeoutRef.current) clearTimeout(timeoutRef.current);
            timeoutRef.current = setTimeout(() => setCopied(false), 1500);
          }
        }}
        aria-label={`Copy producer address ${miner}`}
        title={copied ? 'Copied' : 'Copy full address'}
        className="inline-flex items-center text-[var(--text-tertiary)] hover:text-[var(--text-primary)] opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
      >
        <Copy className="w-3 h-3" aria-hidden="true" />
      </button>
    </span>
  );
}

/** One row of the chain-mode / expanded-fleet-row block table: `Block · Txs
 *  · Producer · Seen · Age` (§5.1). */
function BlockRow({
  chainId,
  block,
  now,
  showUtc,
  coinbaseCounts,
}: {
  chainId: number;
  block: StatsRecentBlock;
  now: number;
  showUtc: boolean;
  coinbaseCounts: Record<string, number> | undefined;
}) {
  const seenLag = computeSeenLag(block.blockTs, block.firstSeenAt);
  const chip = producerChip(block.miner, coinbaseCounts);
  const ageMs = ageSourceMs(block.blockTs, block.firstSeenAt);

  return (
    <tr className="group hover:bg-[var(--bg-hover)] transition-colors">
      <td className="px-3 py-1.5 whitespace-nowrap">
        <BlockNumberCell chainId={chainId} block={block} />
      </td>
      <td
        className="px-3 py-1.5 font-mono-nums whitespace-nowrap"
        title={block.txCount == null ? 'Transaction count not reported.' : undefined}
      >
        <span className={block.txCount ? 'text-[var(--text-secondary)]' : 'text-[var(--text-muted)]'}>
          {block.txCount == null ? '—' : block.txCount.toLocaleString('en-US')}
        </span>
      </td>
      <td
        className="px-3 py-1.5 whitespace-nowrap hidden sm:table-cell"
        title={block.miner ? undefined : 'Producer not reported for this block.'}
      >
        {block.miner ? (
          <ProducerValue miner={block.miner} chip={chip} />
        ) : (
          <span className="font-mono text-xs text-[var(--text-tertiary)]">—</span>
        )}
      </td>
      <td
        className="px-3 py-1.5 font-mono-nums text-[var(--text-secondary)] whitespace-nowrap hidden sm:table-cell"
        title={seenLag.title}
      >
        {seenLag.text}
      </td>
      {/* aria-live="off": the age ticks every second — a polite
          live region would re-announce it forever. */}
      <td
        aria-live="off"
        className="px-3 py-1.5 font-mono-nums text-[var(--text-secondary)] whitespace-nowrap min-w-[7ch]"
        title={ageMs == null ? 'No timestamp reported — age unknown.' : undefined}
      >
        {ageOrUtcText(block.blockTs, block.firstSeenAt, now, showUtc)}
      </td>
    </tr>
  );
}

function AgeHeaderButton({ showUtc, onToggle }: { showUtc: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      className="inline-flex items-center gap-1 hover:text-[var(--text-primary)]"
      title={showUtc ? 'Showing UTC time — click for relative age' : 'Showing time since block — click for UTC time'}
    >
      {showUtc ? 'Time (UTC)' : 'Age'}
      <span aria-hidden="true">⇄</span>
    </button>
  );
}

const HEADER_CELL = 'px-3 py-2 text-left text-xs font-medium text-[var(--text-secondary)] whitespace-nowrap';

/** Chain mode's 5-column block table (also reused, minus the panel-level
 *  header, inside a fleet-mode expanded row — §9 step 1). */
function ChainBlockTable({
  chainId,
  blocks,
  now,
  showUtc,
  onToggleUtc,
  coinbaseCounts,
  caption,
}: {
  chainId: number;
  blocks: StatsRecentBlock[];
  now: number;
  showUtc: boolean;
  onToggleUtc: () => void;
  coinbaseCounts: Record<string, number> | undefined;
  caption: string;
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm tracking-[-0.15px]">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr className="border-b border-[var(--border-subtle)]">
            <th scope="col" className={HEADER_CELL}>
              Block
            </th>
            <th scope="col" className={HEADER_CELL}>
              Txs
            </th>
            <th scope="col" className={`${HEADER_CELL} hidden sm:table-cell`}>
              Producer
            </th>
            <th scope="col" className={`${HEADER_CELL} hidden sm:table-cell`}>
              Seen
            </th>
            <th scope="col" className={HEADER_CELL}>
              <AgeHeaderButton showUtc={showUtc} onToggle={onToggleUtc} />
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-[var(--border-subtle)]">
          {blocks.map((b) => (
            <BlockRow key={b.number} chainId={chainId} block={b} now={now} showUtc={showUtc} coinbaseCounts={coinbaseCounts} />
          ))}
        </tbody>
      </table>
      {explorerHost(chainId) == null && (
        <p className="px-3 py-2 text-xs text-[var(--text-tertiary)]">
          No public explorer is known for this network — block links are unavailable. (Chain registry: lib/chains.ts)
        </p>
      )}
    </div>
  );
}

const STALE_CHAIN_MODE_TEXT = (name: string) =>
  `No fresh blocks observed on ${name} in the last hour — its nodes are still reporting, but the chain may be halted or its reporters stale. Nothing is shown rather than replaying old blocks.`;
const WAITING_TEXT = 'No blocks yet — waiting for the next broadcast…';
const STALE_FLEET_ROW_TEXT = 'No fresh blocks observed in the last hour';
const STALE_FLEET_ROW_TITLE =
  'Nodes on this network are reporting, but no new block has been seen for over an hour. The network may be halted or its reporters stale.';

/** Chain mode: single network, `?net=X` (§5.1). */
function ChainModePanel({
  chainId,
  blocks,
  networks,
  now,
  showUtc,
  onToggleUtc,
  coinbaseCounts,
}: {
  chainId: number;
  blocks: StatsRecentBlock[];
  networks: StatsNetworkSummary[];
  now: number;
  showUtc: boolean;
  onToggleUtc: () => void;
  coinbaseCounts: Record<string, number> | undefined;
}) {
  const identity = chainIdentity(chainId);
  const summary = networks.find((n) => n.chainId === chainId);
  const base = explorerBaseUrl(chainId);
  const host = explorerHost(chainId);

  const header = (
    <div className="flex items-center justify-between gap-2 mb-1 flex-wrap">
      <h2 className="text-base font-medium text-[var(--text-primary)] flex items-center gap-2">
        Recent Blocks
        <span className="inline-flex items-center gap-1.5 text-sm font-normal text-[var(--text-secondary)]">
          <span aria-hidden="true" className={`inline-block w-2 h-2 rounded-full ${identity.dotClass}`} />
          {identity.name}
          {identity.showIdSuffix && <span className="text-[var(--text-muted)]">#{chainId}</span>}
        </span>
      </h2>
      {base && host && (
        <a
          href={base}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`View ${identity.name} on ${host} (opens in new tab)`}
          className="inline-flex items-center gap-1 text-xs text-[var(--accent-blue)] hover:opacity-80"
        >
          View on {host}
          <ExternalLink className="w-3 h-3" aria-hidden="true" />
        </a>
      )}
    </div>
  );

  if (blocks.length === 0) {
    const stale = summary?.blocksFresh === false;
    return (
      <section aria-label="Recent blocks" className="card-xdc">
        {header}
        <p className="text-xs text-[var(--text-tertiary)] mb-2">
          Last 15 blocks observed via fleet telemetry — newest first
        </p>
        <div className="h-[120px] flex items-center justify-center text-center px-4 text-xs text-[var(--text-secondary)]">
          {stale ? STALE_CHAIN_MODE_TEXT(identity.name) : WAITING_TEXT}
        </div>
      </section>
    );
  }

  return (
    <section aria-label="Recent blocks" className="card-xdc">
      {header}
      <p className="text-xs text-[var(--text-tertiary)] mb-2">
        Last {blocks.length} blocks observed via fleet telemetry — newest first
      </p>
      <ChainBlockTable
        chainId={chainId}
        blocks={blocks}
        now={now}
        showUtc={showUtc}
        onToggleUtc={onToggleUtc}
        coinbaseCounts={coinbaseCounts}
        caption={`Last ${blocks.length} blocks on ${identity.name}, newest first`}
      />
    </section>
  );
}

/** Fleet mode ('all'): one row per chain, expandable in place (§5.2). */
function FleetRow({
  chainId,
  blocks,
  now,
  showUtc,
  onToggleUtc,
  coinbaseCounts,
  expanded,
  onToggleExpand,
  onSelectNetwork,
}: {
  chainId: number;
  blocks: StatsRecentBlock[];
  now: number;
  showUtc: boolean;
  onToggleUtc: () => void;
  coinbaseCounts: Record<string, number> | undefined;
  expanded: boolean;
  onToggleExpand: () => void;
  onSelectNetwork: (chainId: number) => void;
}) {
  const identity = chainIdentity(chainId);
  const expansionId = `recent-blocks-expand-${chainId}`;
  const latest = blocks[0];

  return (
    <>
      <tr className="group hover:bg-[var(--bg-hover)] transition-colors">
        <td className="px-3 py-1.5 whitespace-nowrap">
          <button
            type="button"
            onClick={() => onSelectNetwork(chainId)}
            title={`View ${identity.name} on its own`}
            className="inline-flex items-center gap-1.5 text-left hover:text-[var(--accent-blue)]"
          >
            <span aria-hidden="true" className={`inline-block w-2 h-2 rounded-full ${identity.dotClass}`} />
            <span className="text-[var(--text-primary)]">{identity.name}</span>
            {identity.showIdSuffix && <span className="text-[var(--text-muted)]">#{chainId}</span>}
          </button>
        </td>
        {latest ? (
          <>
            <td className="px-3 py-1.5 whitespace-nowrap">
              <BlockNumberCell chainId={chainId} block={latest} />
            </td>
            <td
              className="px-3 py-1.5 whitespace-nowrap hidden sm:table-cell"
              title={latest.miner ? undefined : 'Producer not reported for this block.'}
            >
              {latest.miner ? (
                <ProducerValue miner={latest.miner} chip={producerChip(latest.miner, coinbaseCounts)} />
              ) : (
                <span className="font-mono text-xs text-[var(--text-tertiary)]">—</span>
              )}
            </td>
            <td
              className="px-3 py-1.5 font-mono-nums text-[var(--text-secondary)] whitespace-nowrap hidden sm:table-cell"
              title={computeSeenLag(latest.blockTs, latest.firstSeenAt).title}
            >
              {computeSeenLag(latest.blockTs, latest.firstSeenAt).text}
            </td>
            {/* aria-live="off": the age ticks every second — a polite
                live region would re-announce it forever. */}
            <td
              aria-live="off"
              className="px-3 py-1.5 font-mono-nums text-[var(--text-secondary)] whitespace-nowrap min-w-[7ch]"
              title={ageSourceMs(latest.blockTs, latest.firstSeenAt) == null ? 'No timestamp reported — age unknown.' : undefined}
            >
              {ageOrUtcText(latest.blockTs, latest.firstSeenAt, now, showUtc)}
            </td>
          </>
        ) : (
          <td colSpan={4} className="px-3 py-1.5 text-xs text-[var(--text-secondary)]" title={STALE_FLEET_ROW_TITLE}>
            {STALE_FLEET_ROW_TEXT}
          </td>
        )}
        <td className="px-2 py-1.5 text-right">
          <button
            type="button"
            onClick={onToggleExpand}
            aria-expanded={expanded}
            aria-controls={expansionId}
            aria-label={expanded ? `Collapse ${identity.name} block details` : `Expand ${identity.name} block details`}
            className="inline-flex items-center justify-center text-[var(--text-tertiary)] hover:text-[var(--text-primary)]"
          >
            <ChevronDown
              className={`w-3.5 h-3.5 transition-transform${expanded ? '' : ' -rotate-90'}`}
              aria-hidden="true"
            />
          </button>
        </td>
      </tr>
      {expanded && (
        <tr id={expansionId}>
          <td colSpan={6} className="px-3 pb-3">
            {blocks.length > 0 ? (
              <ChainBlockTable
                chainId={chainId}
                blocks={blocks}
                now={now}
                showUtc={showUtc}
                onToggleUtc={onToggleUtc}
                coinbaseCounts={coinbaseCounts}
                caption={`Last ${blocks.length} blocks on ${identity.name}, newest first`}
              />
            ) : (
              <p className="text-xs text-[var(--text-secondary)] py-2" title={STALE_FLEET_ROW_TITLE}>
                {STALE_CHAIN_MODE_TEXT(identity.name)}
              </p>
            )}
          </td>
        </tr>
      )}
    </>
  );
}

function FleetModePanel({
  chainIds,
  recentByChain,
  now,
  showUtc,
  onToggleUtc,
  coinbasesByChain,
  expandedChains,
  onToggleExpand,
  onSelectNetwork,
}: {
  chainIds: number[];
  recentByChain: Record<string, StatsRecentBlock[]>;
  now: number;
  showUtc: boolean;
  onToggleUtc: () => void;
  coinbasesByChain: Record<number, Record<string, number>> | undefined;
  expandedChains: Set<number>;
  onToggleExpand: (chainId: number) => void;
  onSelectNetwork: (chainId: number) => void;
}) {
  if (chainIds.length === 0) {
    return (
      <section aria-label="Recent blocks" className="card-xdc">
        <h2 className="text-base font-medium text-[var(--text-primary)] mb-2">Recent Blocks</h2>
        <div className="h-[120px] flex items-center justify-center text-center px-4 text-xs text-[var(--text-secondary)]">
          {WAITING_TEXT}
        </div>
      </section>
    );
  }

  return (
    <section aria-label="Recent blocks" className="card-xdc">
      <h2 className="text-base font-medium text-[var(--text-primary)] mb-1">
        Recent Blocks · {chainIds.length} network{chainIds.length === 1 ? '' : 's'} reporting
      </h2>
      <p className="text-xs text-[var(--text-tertiary)] mb-2">Latest block observed per network via fleet telemetry</p>
      <div className="overflow-x-auto">
        <table className="w-full text-sm tracking-[-0.15px]">
          <caption className="sr-only">
            Latest observed block per network, {chainIds.length} networks; expand a row for that network&apos;s
            recent blocks
          </caption>
          <thead>
            <tr className="border-b border-[var(--border-subtle)]">
              <th scope="col" className={HEADER_CELL}>
                Network
              </th>
              <th scope="col" className={HEADER_CELL}>
                Latest block
              </th>
              <th scope="col" className={`${HEADER_CELL} hidden sm:table-cell`}>
                Producer
              </th>
              <th scope="col" className={`${HEADER_CELL} hidden sm:table-cell`}>
                Seen
              </th>
              <th scope="col" className={HEADER_CELL}>
                <AgeHeaderButton showUtc={showUtc} onToggle={onToggleUtc} />
              </th>
              <th scope="col" className="px-2 py-2 w-8">
                <span className="sr-only">Expand</span>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border-subtle)]">
            {chainIds.map((chainId) => (
              <FleetRow
                key={chainId}
                chainId={chainId}
                blocks={recentByChain[String(chainId)] ?? []}
                now={now}
                showUtc={showUtc}
                onToggleUtc={onToggleUtc}
                coinbaseCounts={coinbasesByChain?.[chainId]}
                expanded={expandedChains.has(chainId)}
                onToggleExpand={() => onToggleExpand(chainId)}
                onSelectNetwork={onSelectNetwork}
              />
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/**
 * Recent-blocks live ticker for /stats (RT-UI-1, revamped #916/#913): two
 * rendering modes driven by the existing network selector.
 *
 *  - Fleet mode (`selected === 'all'`): one row per fresh chain, showing
 *    that chain's newest observed block, expandable in place to the full
 *    15-block window. Fixes the #916 defect where "all" discarded every
 *    chain's data but one.
 *  - Chain mode (`?net=X`): the 15-row block list for that chain, with
 *    per-row network identity folded into the header (constants live in the
 *    header, #913) and columns redesigned to drop dead/duplicated data
 *    (Hash, Gas Used) in favor of Seen (observation lag) and a Producer
 *    correlation chip.
 *
 * Ages re-render client-side every second so the panel stays alive between
 * the ~10s WS pushes; all colors are theme CSS vars.
 */
export default function RecentBlocks({
  recentByChain,
  networks,
  selected,
  coinbasesByChain,
  onSelectNetwork,
}: RecentBlocksProps) {
  // 1s tick driving the Age column; independent of the ~10s WS cadence.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  // Age <-> UTC header toggle (§5.1/§9 step 4): panel-local state, default
  // Age, shared by every table this panel renders (chain mode, fleet mode,
  // and any expanded fleet row).
  const [showUtc, setShowUtc] = useState(false);
  const toggleUtc = () => setShowUtc((v) => !v);

  // Fleet-mode expand state: pure client `Set<number>` of expanded chain
  // ids, reset whenever the selector changes (§9 step 1 interaction model).
  const [expandedChains, setExpandedChains] = useState<Set<number>>(() => new Set());
  useEffect(() => {
    setExpandedChains(new Set());
  }, [selected]);
  const toggleExpand = (chainId: number) => {
    setExpandedChains((prev) => {
      const next = new Set(prev);
      if (next.has(chainId)) next.delete(chainId);
      else next.add(chainId);
      return next;
    });
  };

  const fleetIds = useMemo(() => fleetChainIds(networks, recentByChain), [networks, recentByChain]);

  if (recentByChain == null) {
    return (
      <section aria-label="Recent blocks" className="card-xdc">
        <h2 className="text-base font-medium text-[var(--text-primary)] mb-2">Recent Blocks</h2>
        <div className="h-[120px] flex items-center justify-center text-center px-4 text-xs text-[var(--text-secondary)]">
          {WAITING_TEXT}
        </div>
      </section>
    );
  }

  if (selected === 'all') {
    return (
      <FleetModePanel
        chainIds={fleetIds}
        recentByChain={recentByChain}
        now={now}
        showUtc={showUtc}
        onToggleUtc={toggleUtc}
        coinbasesByChain={coinbasesByChain}
        expandedChains={expandedChains}
        onToggleExpand={toggleExpand}
        onSelectNetwork={onSelectNetwork ?? (() => {})}
      />
    );
  }

  return (
    <ChainModePanel
      chainId={selected}
      blocks={recentByChain[String(selected)] ?? []}
      networks={networks}
      now={now}
      showUtc={showUtc}
      onToggleUtc={toggleUtc}
      coinbaseCounts={coinbasesByChain?.[selected]}
    />
  );
}
