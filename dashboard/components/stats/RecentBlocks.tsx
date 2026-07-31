'use client';

import { useEffect, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import type { StatsNetworkSummary, StatsRecentBlock } from '@/lib/hooks/useWebSocket';
import { chainIdentity } from '@/lib/chain-identity';
import {
  computeSeenLag,
  producerChip,
  explorerBaseUrl,
  explorerHost,
  formatTipAge,
  computeWindowSummary,
  formatWindowSummaryLine,
  staleChainModeText,
  WAITING_FOR_BLOCKS_TEXT,
} from '@/lib/recent-blocks';
import ChainBlockTable, { BlockNumberCell, ProducerValue } from './ChainBlockTable';

// Re-exported for backward compatibility — formatAge now lives in
// lib/recent-blocks.ts (pure, directly testable) alongside the other age
// helpers it shares a definition with, but existing callers/tests import it
// from this module.
export { formatAge } from '@/lib/recent-blocks';

export interface RecentBlocksProps {
  /** Per-chain 15-block window, keyed by chain id (the WS `blocks.recent`
   *  payload). `null` only until the first `blocks` broadcast arrives — the
   *  SSR snapshot carries no blocks data at all. */
  recentByChain: Record<string, StatsRecentBlock[]> | null;
  /** Live network summaries (`nodes.network`) — supplies `blocksFresh` for
   *  the stale-vs-loading distinction. */
  networks: StatsNetworkSummary[];
  /** The single chain this panel renders (#936 step 2: fleet mode moved to
   *  components/stats/ChainBoard.tsx's row expansion — this component is
   *  chain-mode only now, always rendered with one concrete chain id). */
  chainId: number;
  /**
   * #916 §5.1 Producer correlation chip: per-chain, lower-cased coinbase ->
   * share-count map (`lib/stats-row.ts` `coinbaseShareCountsByChain`).
   * Optional — omitted means no chip renders (never fabricated).
   */
  coinbasesByChain?: Record<number, Record<string, number>>;
}

/** Every non-ready state (loading, waiting, stalled) anchors to this
 *  min-height instead of a fixed empty box (#936 step 4 — the old
 *  `h-[120px]` void goes). Measured to match the collapsed-card's own
 *  content height (tip line + window line + details summary, ~64px) so the
 *  loading -> ready transition doesn't shift the page. */
const STATE_MIN_HEIGHT = 'min-h-[64px]';

/**
 * Tip line: the newest block in the window rendered inline as one sentence
 * carrying the same five facts the old always-open table spent 480px on —
 * `#13,521 ⧉ · 0 txs · by 0x70f2…87b2 ×8 · seen +0.1s · 2s ago`. Same cell
 * rules as the expanded table: BlockNumberCell's explorer-link/copy-hash
 * behaviour, the producer `×N` chip, the existing Seen skew/null wording.
 */
function TipLine({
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
  const ageText = formatTipAge(block.blockTs, block.firstSeenAt, now, showUtc);
  const dot = (
    <span aria-hidden="true" className="text-[var(--text-tertiary)]">
      ·
    </span>
  );

  return (
    <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-sm">
      <BlockNumberCell chainId={chainId} block={block} />
      {dot}
      <span
        className={block.txCount ? 'text-[var(--text-secondary)]' : 'text-[var(--text-muted)]'}
        title={block.txCount == null ? 'Transaction count not reported.' : undefined}
      >
        {block.txCount == null ? '—' : block.txCount.toLocaleString('en-US')} txs
      </span>
      {dot}
      {block.miner ? (
        <span className="inline-flex items-center gap-1 text-[var(--text-secondary)]">
          by <ProducerValue miner={block.miner} chip={chip} />
        </span>
      ) : (
        <span className="font-mono text-xs text-[var(--text-tertiary)]" title="Producer not reported for this block.">
          by —
        </span>
      )}
      {dot}
      <span className="text-[var(--text-secondary)]" title={seenLag.title}>
        seen {seenLag.text}
      </span>
      {dot}
      {/* aria-live="off": the age ticks every second — a polite live
          region would re-announce it forever. */}
      <span
        aria-live="off"
        className="font-mono-nums text-[var(--text-secondary)] min-w-[7ch]"
        title={ageText === '—' ? 'No timestamp reported — age unknown.' : undefined}
      >
        {ageText}
      </span>
    </p>
  );
}

/** The derived window-summary line — this panel's replacement for the 14
 *  rows the tip line doesn't cover. Every value comes from the same
 *  15-block window already in hand (zero payload change): span, median
 *  cadence, distinct producer count, and the Seen median/max (with skewed
 *  samples named and excluded — #936 step 3). */
function WindowLine({ blocks }: { blocks: StatsRecentBlock[] }) {
  const summary = computeWindowSummary(blocks);
  if (!summary) return null;
  return <p className="text-xs text-[var(--text-tertiary)]">{formatWindowSummaryLine(summary)}</p>;
}

/** Chain mode: single network, `?net=X`. Default (collapsed) state is the
 *  tip line + window line + a `<details>` opt-in to the full table (#936
 *  step 1) — replacing the always-open 15-row table that cost ~480px to
 *  state roughly four facts on a chain where Txs is constant zero and
 *  Producer/Block/Age are a round-robin, a counter, and an arithmetic
 *  ladder. Only Seen genuinely varies, and it stays visible (median + max)
 *  without expanding. */
export default function RecentBlocks({ recentByChain, networks, chainId, coinbasesByChain }: RecentBlocksProps) {
  // 1s tick driving the ticking age; independent of the ~10s WS cadence.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  // Age <-> UTC toggle: panel-local state, default Age, shared by the tip
  // line and the expanded table (a toggle flipped inside the expansion
  // stays flipped if the panel is collapsed and re-expanded).
  const [showUtc, setShowUtc] = useState(false);
  const toggleUtc = () => setShowUtc((v) => !v);

  if (recentByChain == null) {
    return (
      <section aria-label="Recent blocks" className="card-xdc">
        <h2 className="text-base font-medium text-[var(--text-primary)] mb-2">Recent Blocks</h2>
        <div className={`${STATE_MIN_HEIGHT} flex items-center justify-center text-center px-4 text-xs text-[var(--text-secondary)]`}>
          {WAITING_FOR_BLOCKS_TEXT}
        </div>
      </section>
    );
  }

  const identity = chainIdentity(chainId);
  const summary = networks.find((n) => n.chainId === chainId);
  const base = explorerBaseUrl(chainId);
  const host = explorerHost(chainId);
  const blocks = recentByChain[String(chainId)] ?? [];
  const coinbaseCounts = coinbasesByChain?.[chainId];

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
    // Stalled is a COMMON state here (several chains are stalled for days),
    // not an edge case — it must never look like a loading failure, and an
    // affordance that opens nothing (an expander with no rows to expand) is
    // a lie, so none is rendered (#936 step 4).
    const stale = summary?.blocksFresh === false;
    return (
      <section aria-label="Recent blocks" className="card-xdc">
        {header}
        <div className={`${STATE_MIN_HEIGHT} flex items-center justify-center text-center px-4 text-xs text-[var(--text-secondary)]`}>
          {stale ? staleChainModeText(identity.name) : WAITING_FOR_BLOCKS_TEXT}
        </div>
      </section>
    );
  }

  const tip = blocks[0]!;

  return (
    <section aria-label="Recent blocks" className="card-xdc">
      {header}
      <TipLine chainId={chainId} block={tip} now={now} showUtc={showUtc} coinbaseCounts={coinbaseCounts} />
      <WindowLine blocks={blocks} />
      <details className="mt-1.5">
        <summary className="cursor-pointer text-xs text-[var(--text-secondary)] select-none hover:text-[var(--text-primary)]">
          Show all {blocks.length} block{blocks.length === 1 ? '' : 's'}
        </summary>
        <div className="mt-2">
          <ChainBlockTable
            chainId={chainId}
            blocks={blocks}
            now={now}
            showUtc={showUtc}
            onToggleUtc={toggleUtc}
            coinbaseCounts={coinbaseCounts}
            caption={`Last ${blocks.length} blocks on ${identity.name}, newest first`}
          />
        </div>
      </details>
    </section>
  );
}
