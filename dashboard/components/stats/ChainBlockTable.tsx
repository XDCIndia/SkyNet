'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Copy, ExternalLink } from 'lucide-react';
import type { StatsRecentBlock } from '@/lib/hooks/useWebSocket';
import { copyToClipboard } from '@/lib/ui-utils';
import {
  computeSeenLag,
  producerChip,
  blockExplorerLink,
  explorerHost,
  ageOrUtcText,
  type ProducerChip,
} from '@/lib/recent-blocks';

/**
 * The chain-mode / board-expansion 5-column block table: `Block · Txs ·
 * Producer · Seen · Age`. Extracted out of components/stats/RecentBlocks.tsx
 * (#936 step 2) so components/stats/ChainBoard.tsx's per-row chevron
 * expansion can reuse the identical table without a circular import between
 * the two panels.
 */

export function truncateMiddle(value: string, start: number, end: number): string {
  if (value.length <= start + end + 1) return value;
  return `${value.slice(0, start)}…${value.slice(-end)}`;
}

/**
 * One-shot value flash: a brief background wash on the Block cell whenever
 * the observed hash changes since the previous render — "a block's
 * *identity* changed here", distinct from the Age cell ticking every
 * second. Same pattern as StatsNodeTable's row-level flash (#879): refs
 * mutated deterministically during render, the actual DOM class toggle
 * deferred to a `useEffect` keyed on a generation counter so the
 * component's own key never has to change (no remount, no reconciliation
 * churn). `prefers-reduced-motion: reduce` collapses the CSS animation to
 * ~0ms globally (app/globals.css).
 */
export function FlashOnHashChange({ hash, children }: { hash: string | null; children: ReactNode }) {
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
 * absent whenever the hash itself is absent (the number is never null, but
 * there is nothing to copy without a hash). Reused verbatim by both the
 * table row and the collapsed tip line.
 */
export function BlockNumberCell({ chainId, block }: { chainId: number; block: StatsRecentBlock }) {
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
 * `×N` correlation chip and a copy affordance. Never a node name — see
 * lib/recent-blocks.ts producerChip's doc comment. Reused verbatim by both
 * the table row and the collapsed tip line.
 */
export function ProducerValue({ miner, chip }: { miner: string; chip: ProducerChip }) {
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

/** One row of the 5-column block table. */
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
  const ageUnknown = ageOrUtcText(block.blockTs, block.firstSeenAt, now, false) === '—';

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
        title={ageUnknown ? 'No timestamp reported — age unknown.' : undefined}
      >
        {ageOrUtcText(block.blockTs, block.firstSeenAt, now, showUtc)}
      </td>
    </tr>
  );
}

export function AgeHeaderButton({ showUtc, onToggle }: { showUtc: boolean; onToggle: () => void }) {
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

export const HEADER_CELL = 'px-3 py-2 text-left text-xs font-medium text-[var(--text-secondary)] whitespace-nowrap';

/** Chain mode's 5-column block table (also reused, minus panel-level chrome,
 *  inside a ChainBoard expanded row — #936 step 2). */
export default function ChainBlockTable({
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
