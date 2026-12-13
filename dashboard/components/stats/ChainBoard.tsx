'use client';

import { PqChip } from '@/components/PqStatus';
import { PQ_CHAIN_IDS } from '@/lib/pq-declarations';
import { Fragment, useEffect, useMemo, useState } from 'react';
import {
  buildChainBoardRows,
  deadChainCount,
  deadChains,
  type ChainBoardRow,
  type DeadChainEntry,
} from '@/lib/chain-board';
import { measureChainTipAge, formatDurationHuman, type ChainTipAge } from '@/lib/chain-tip-age';
import type { Measured } from '@/lib/measured-contract';
import { getChainConfig, HIDDEN_CHAIN_IDS } from '@/lib/chains';
import { chainParamSource } from '@/lib/xdpos-panel';
import { computeSeenLag, staleChainModeText } from '@/lib/recent-blocks';
import ChainBlockTable from './ChainBlockTable';
import type { StatsNetworkSummary, StatsNode, StatsBlocksPayload, StatsRecentBlock } from '@/lib/hooks/useWebSocket';
import type { ChainVerdictContext, NodeBaselineInput } from '@/lib/stats-underperformance';
import { ChevronDown } from 'lucide-react';

export interface ChainBoardProps {
  /** The FULL, unfiltered network summaries (every chain id ever recorded) —
   *  must come from the unfiltered ('all') WS payload, never a single-chain
   *  narrowed one, or every chain but the selected one reads as dead. */
  network: StatsNetworkSummary[];
  /** The FULL, unfiltered node list, same caveat as `network` above. */
  nodes: StatsNode[];
  chainVerdictContext: Record<number, ChainVerdictContext>;
  nodeBaselines: Record<string, { coverage: NodeBaselineInput; propagation: NodeBaselineInput }>;
  blocksCharts: StatsBlocksPayload['charts'] | null | undefined;
  /** The unfiltered `blocks.recent` WS payload (#936 step 2 — the fleet-mode
   *  Recent Blocks panel folded into the board: a `Seen` column plus a
   *  chevron row-expansion into the identical chain-mode block table). Same
   *  "must be unfiltered" caveat as `network`/`nodes` — when `selected ===
   *  'all'` the WS subscription carries every chain's blocks already, so
   *  this is zero payload change, just a prop threaded down. `null` only
   *  until the first `blocks` broadcast arrives. */
  recentByChain: Record<string, StatsRecentBlock[]> | null;
  /** #916 §5.1 producer correlation chip, reused verbatim in the expanded
   *  row's table — see lib/recent-blocks.ts producerChip's doc comment. */
  coinbasesByChain?: Record<number, Record<string, number>>;
  /** Sets `?net=<id>` via the page's existing handleNetworkChange — the
   *  board is a navigation surface, not a data owner. */
  onSelectChain: (chainId: number) => void;
  now: number | null;
}

interface RawTip {
  lastBlockNumber: number | null;
  lastBlockTs: string | null;
}

/** Compact text sparkline — no charting dependency, matches the design
 *  mockup's own "▁▂▃▄▅▆▇" notation. Bucketed into at most 12 bars so a long
 *  hour of 2s blocks (~1800 samples) doesn't render 1800 characters. */
const SPARK_CHARS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
function sparkline(values: number[]): string {
  const MAX_BARS = 12;
  const bucketSize = Math.max(1, Math.ceil(values.length / MAX_BARS));
  const bars: number[] = [];
  for (let i = 0; i < values.length; i += bucketSize) {
    const slice = values.slice(i, i + bucketSize);
    bars.push(slice.reduce((a, b) => a + b, 0) / slice.length);
  }
  const min = Math.min(...bars);
  const max = Math.max(...bars);
  const range = max - min;
  return bars
    .map((v) => {
      const idx = range > 0 ? Math.min(SPARK_CHARS.length - 1, Math.floor(((v - min) / range) * (SPARK_CHARS.length - 1))) : 0;
      return SPARK_CHARS[idx];
    })
    .join('');
}

function VerdictCell({ row }: { row: ChainBoardRow }) {
  const s = row.verdictSummary;
  const cells: Array<{ text: string; colorClass: string }> = [];
  if (s.failing > 0) cells.push({ text: `${s.failing}✕`, colorClass: 'text-[var(--critical)]' });
  if (s.degraded > 0) cells.push({ text: `${s.degraded}▲`, colorClass: 'text-[var(--warning)]' });
  if (s.offline > 0) cells.push({ text: `${s.offline}○`, colorClass: 'text-[var(--text-muted)]' });
  if (s.unmeasured > 0) cells.push({ text: `${s.unmeasured} unmeasured`, colorClass: 'text-[var(--text-muted)]' });
  if (s.atHead > 0) cells.push({ text: `${s.atHead}✓`, colorClass: 'text-[var(--success)]' });
  if (cells.length === 0) {
    return <span className="text-[var(--text-tertiary)]">no nodes</span>;
  }
  return (
    <span aria-label={row.verdictSummaryText} className="inline-flex flex-wrap items-center gap-1.5 font-mono-nums">
      {cells.map((c, i) => (
        <span key={i} className={c.colorClass}>
          {c.text}
        </span>
      ))}
    </span>
  );
}

function TipCell({ row }: { row: ChainBoardRow }) {
  if (!row.tip.measured) {
    return (
      <details className="text-[var(--text-tertiary)]">
        <summary className="cursor-pointer list-none underline decoration-dotted">not measured</summary>
        <p className="mt-1 text-xs text-[var(--text-muted)] max-w-[16rem]">{row.tip.reason}</p>
      </details>
    );
  }
  return <span className="font-mono-nums">{row.tip.value.blockNumber.toLocaleString()}</span>;
}

function AgeCell({ row }: { row: ChainBoardRow }) {
  if (!row.tip.measured) return <span className="text-[var(--text-tertiary)]">—</span>;
  const ageText = formatDurationHuman(row.tip.value.ageMs);
  if (row.bucket === 'stalled') {
    return (
      <details>
        <summary className="cursor-pointer list-none font-medium text-[var(--critical)] underline decoration-dotted">
          {ageText}
        </summary>
        <p className="mt-1 text-xs text-[var(--text-secondary)] max-w-[20rem]">
          STALLED — last block {ageText} ago. Node lag is not evaluable against a dead tip; {row.nodeCount} node
          {row.nodeCount === 1 ? '' : 's'} still report{row.nodeCount === 1 ? 's' : ''} it.
        </p>
      </details>
    );
  }
  return <span>{ageText}</span>;
}

/**
 * Seen (observation lag) for a chain's latest observed block — #936 step 2:
 * the fleet-mode Recent Blocks panel's only unique-vs-the-board content
 * besides Producer/the expand affordance, folded in as its own column so
 * folding the panel away doesn't lose the one fact an explorer structurally
 * cannot show. `latest` is `undefined` both while blocks haven't arrived yet
 * for this chain and for a stalled chain with no fresh window — those read
 * as an honest `—`, never a fabricated value.
 */
function SeenCell({ latest }: { latest: StatsRecentBlock | undefined }) {
  if (!latest) {
    return (
      <span className="text-[var(--text-tertiary)]" title="No block observed yet on this network.">
        —
      </span>
    );
  }
  const seen = computeSeenLag(latest.blockTs, latest.firstSeenAt);
  return (
    <span className="font-mono-nums text-[var(--text-secondary)]" title={seen.title}>
      {seen.text}
    </span>
  );
}

function TrendCell({ row }: { row: ChainBoardRow }) {
  if (!row.trend.measured) {
    return (
      <details className="text-[var(--text-tertiary)]">
        <summary className="cursor-pointer list-none underline decoration-dotted">unmeasured</summary>
        <p className="mt-1 text-xs text-[var(--text-muted)] max-w-[16rem]">{row.trend.reason}</p>
      </details>
    );
  }
  const text = sparkline(row.trend.value);
  const avgMs = row.trend.value.reduce((a, b) => a + b, 0) / row.trend.value.length;
  return (
    <span
      role="img"
      aria-label={`Block cadence steady around ${(avgMs / 1000).toFixed(1)}s over the last hour`}
      className="font-mono tracking-tighter text-[var(--text-secondary)]"
    >
      {text}
    </span>
  );
}

function ChainNameCell({ row, onSelectChain }: { row: ChainBoardRow; onSelectChain: (chainId: number) => void }) {
  const cfg = getChainConfig(row.chainId);
  const bucketGlyph =
    row.bucket === 'stalled' ? (
      <span aria-label="Chain stalled" className="text-[var(--critical)]">✕</span>
    ) : row.bucket === 'failing' || row.bucket === 'degraded' ? (
      <span aria-label="Chain needs attention" className="text-[var(--warning)]">▲</span>
    ) : null;
  return (
    <span className="inline-flex items-center gap-1.5">
      {bucketGlyph}
      <button
        type="button"
        onClick={() => onSelectChain(row.chainId)}
        className="inline-flex items-center gap-1 font-medium text-[var(--text-primary)] hover:text-[var(--accent-blue)] hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-blue)]"
      >
        <span aria-hidden="true" className={`inline-block w-1.5 h-1.5 rounded-full ${row.identity.dotClass}`} />
        {row.identity.name}
        {row.identity.showIdSuffix && (
          <span className="text-[var(--text-tertiary)] font-normal">{`#${row.chainId}`}</span>
        )}
      </button>
      {PQ_CHAIN_IDS.includes(row.chainId) && <PqChip chainId={row.chainId} />}
      {/* Blocks view (#1267): only chains the indexer covers (favourite + RPC configured), so the link never opens an empty page. */}
      {cfg.favourite && cfg.rpcEnvKey && (
        <a
          href={`/network/blocks?net=${row.chainId}`}
          aria-label={`Open ${row.identity.name}'s blocks and block sizes`}
          className="text-xs text-[var(--accent-blue)] hover:underline"
        >
          Blocks
        </a>
      )}
      {row.hasExplorer && cfg.explorerBaseUrl && (
        <a
          href={cfg.explorerBaseUrl}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Open ${row.identity.name}'s public explorer (opens in a new tab)`}
          className="text-[var(--accent-blue)] hover:underline"
        >
          ↗
        </a>
      )}
    </span>
  );
}

const PARAM_SOURCE_LABEL: Record<ReturnType<typeof chainParamSource>, string> = {
  registry_verified: 'registry, verified',
  registry_unverified: 'registry (unconfirmed)',
  assumed_default: 'assumed default',
};

function ChainFactsDisclosure({ row }: { row: ChainBoardRow }) {
  const paramSource = chainParamSource(row.chainId);
  return (
    <details className="mt-1">
      <summary className="cursor-pointer list-none text-xs text-[var(--text-secondary)] underline decoration-dotted">
        {`▤ ${row.clientBreakdown.length} client key${row.clientBreakdown.length === 1 ? '' : 's'}`}
      </summary>
      <div className="mt-1.5 space-y-1 text-xs text-[var(--text-secondary)] max-w-[24rem]">
        <p>
          {row.clientBreakdown.map((c) => `${c.key} ×${c.count}`).join(' · ') || 'no client reported'}
        </p>
        {row.gasPrice.measured ? (
          <p className="text-[var(--text-tertiary)]">
            Gas price (median): {row.gasPrice.value.toLocaleString()} — reported units, not converted
          </p>
        ) : (
          <p className="text-[var(--text-tertiary)]">Gas price: not reported — {row.gasPrice.reason}</p>
        )}
        {row.country.measured ? (
          <p className="text-[var(--text-tertiary)]">Location: {row.country.value}</p>
        ) : null}
        {!row.hasExplorer && (
          <p className="text-[var(--text-tertiary)]">
            No public explorer for this chain — hash shown for manual comparison only.
          </p>
        )}
        {paramSource !== 'registry_verified' && (
          <p className="text-[var(--text-tertiary)]">
            XDPoS constants for chain {row.chainId}: {PARAM_SOURCE_LABEL[paramSource]} — see the drill-in XDPoS panel.
          </p>
        )}
      </div>
    </details>
  );
}

/**
 * The /stats chain board (#925 step 3) — replaces StatsSummaryTiles +
 * NetworkSelector as the page's primary navigation. One row per chain with
 * live (stale-filtered) nodes, attention-sorted (stalled -> failing ->
 * degraded -> quiet). Clicking a row's name calls `onSelectChain`, which the
 * page wires to the existing `handleNetworkChange` — `?net=` deep links and
 * the WS chain-scoped subscription are untouched by this component.
 */
export default function ChainBoard({
  network,
  nodes,
  chainVerdictContext,
  nodeBaselines,
  blocksCharts,
  recentByChain,
  coinbasesByChain,
  onSelectChain,
  now,
}: ChainBoardProps) {
  // Row expansion (#936 step 2 — the fleet-mode panel's chevron affordance,
  // relocated here): a pure client `Set<number>` of expanded chain ids, zero
  // vertical cost collapsed. No reset-on-selector effect is needed the way
  // the old FleetModePanel needed one — this component only ever mounts
  // while `selected === 'all'` (StatsPageContent swaps it out for a
  // different element when a chain is picked), so it remounts fresh with
  // empty expand state every time the board becomes visible again.
  const [expandedChains, setExpandedChains] = useState<Set<number>>(() => new Set());
  const toggleExpand = (chainId: number) => {
    setExpandedChains((prev) => {
      const next = new Set(prev);
      if (next.has(chainId)) next.delete(chainId);
      else next.add(chainId);
      return next;
    });
  };

  // Age <-> UTC toggle for the expanded row's block table — shared across
  // every expanded row, same as the chain-mode panel's own toggle.
  const [showUtc, setShowUtc] = useState(false);
  const toggleUtc = () => setShowUtc((v) => !v);

  const liveChainIds = useMemo(
    () => Array.from(new Set(network.filter((s) => s.nodeCount > 0 && !HIDDEN_CHAIN_IDS.includes(s.chainId)).map((s) => s.chainId))).sort((a, b) => a - b),
    [network]
  );
  const liveChainIdsKey = liveChainIds.join(',');

  // Per-chain unguarded tip age (#923's /api/v1/stats/chain-tip), fanned out
  // one request per live chain — same per-chain fetch pattern
  // ChainLivenessBanner already uses for one chain, just looped. The route
  // is deliberately single-chainId (see its own doc comment on why "the
  // whole registry" was rejected), so this is N small indexed-query requests
  // rather than one route change.
  const [tipRows, setTipRows] = useState<Record<number, RawTip>>({});
  useEffect(() => {
    if (liveChainIdsKey === '') return;
    let cancelled = false;
    const fetchTips = () => {
      Promise.all(
        liveChainIds.map((chainId) =>
          fetch(`/api/v1/stats/chain-tip?chainId=${chainId}`)
            .then((res) => (res.ok ? res.json() : null))
            .then((json) => ({ chainId, json }))
            .catch(() => ({ chainId, json: null }))
        )
      ).then((results) => {
        if (cancelled) return;
        setTipRows((prev) => {
          const next = { ...prev };
          for (const { chainId, json } of results) {
            if (json?.success) {
              next[chainId] = {
                lastBlockNumber: json.data.lastBlockNumber ?? null,
                lastBlockTs: json.data.lastBlockTs ?? null,
              };
            }
          }
          return next;
        });
      });
    };
    fetchTips();
    // 30s — matches the route's own Cache-Control s-maxage=30.
    const id = setInterval(fetchTips, 30_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [liveChainIdsKey]);

  // Dead-chain last-seen (#925 step 3's new standalone route) — fetched once
  // per mount plus a slow refresh; this is a fleet-wide fact that changes on
  // the order of "a chain came back", not per tick.
  const [lastSeenByChain, setLastSeenByChain] = useState<Record<string, string | null> | null>(null);
  useEffect(() => {
    let cancelled = false;
    const fetchDead = () => {
      fetch('/api/v1/stats/dead-chains')
        .then((res) => (res.ok ? res.json() : null))
        .then((json) => {
          if (!cancelled && json?.success) setLastSeenByChain(json.data.lastSeenByChain ?? {});
        })
        .catch(() => {});
    };
    fetchDead();
    const id = setInterval(fetchDead, 60_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  const tipAges = useMemo(() => {
    const out: Record<number, Measured<ChainTipAge>> = {};
    if (now == null) return out;
    for (const chainId of liveChainIds) {
      const raw = tipRows[chainId];
      if (!raw) continue;
      out[chainId] = measureChainTipAge({ chainId, lastBlockNumber: raw.lastBlockNumber, lastBlockTs: raw.lastBlockTs }, now);
    }
    return out;
  }, [tipRows, liveChainIds, now]);

  const rows = useMemo(
    () =>
      buildChainBoardRows({
        network,
        nodes,
        chainVerdictContext,
        nodeBaselines,
        tipAges,
        blocksCharts: blocksCharts ?? null,
      }),
    [network, nodes, chainVerdictContext, nodeBaselines, tipAges, blocksCharts]
  );

  const deadCount = useMemo(() => deadChainCount(network), [network]);
  const [deadOpen, setDeadOpen] = useState(false);
  const deadList: DeadChainEntry[] = useMemo(
    () => (deadOpen ? deadChains(network, lastSeenByChain) : []),
    [deadOpen, network, lastSeenByChain]
  );

  if (rows.length === 0) {
    return (
      <div className="bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl px-4 py-6 text-center text-sm text-[var(--text-tertiary)]">
        No chains have reported a live node in the last 15 minutes.
      </div>
    );
  }

  return (
    <section aria-label="Chain board" className="bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl overflow-hidden">
      <div className="overflow-x-auto">
        <table className="w-full text-sm tracking-[-0.15px]">
          <caption className="sr-only">
            Chains with live nodes in the last 15 minutes, sorted stalled, then failing, then degraded, then quiet.
            Click a chain to drill in.
          </caption>
          <thead className="bg-[var(--bg-header)]">
            <tr className="border-b border-[var(--border-subtle)]">
              {['Chain', 'Tip', 'Age', 'Seen', 'Nodes', 'Clients', 'Verdicts', 'Trend'].map((label) => (
                <th key={label} scope="col" className="px-3 py-2 text-left text-xs font-medium text-[var(--text-secondary)] whitespace-nowrap">
                  {label}
                </th>
              ))}
              <th scope="col" className="px-2 py-2 w-8">
                <span className="sr-only">Expand</span>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border-subtle)]">
            {rows.map((row) => {
              const blocks = recentByChain?.[String(row.chainId)] ?? [];
              const latest = blocks[0];
              // #936 step 4: an affordance that opens nothing is a lie — a
              // chevron only renders when there is either a block window to
              // show, or a stalled reason worth surfacing. A chain with live
              // nodes but no block data yet (still "waiting", not stalled)
              // gets no expander, same as the chain-mode panel's own rule.
              const canExpand = blocks.length > 0 || row.liveness === 'stalled';
              const expanded = expandedChains.has(row.chainId);
              const expansionId = `chain-board-expand-${row.chainId}`;
              return (
                <Fragment key={row.chainId}>
                  <tr className="align-top">
                    <td className="px-3 py-2 whitespace-nowrap">
                      <ChainNameCell row={row} onSelectChain={onSelectChain} />
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <TipCell row={row} />
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <AgeCell row={row} />
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <SeenCell latest={latest} />
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap font-mono-nums">{row.nodeCount}</td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <ChainFactsDisclosure row={row} />
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <VerdictCell row={row} />
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <TrendCell row={row} />
                    </td>
                    <td className="px-2 py-2 text-right">
                      {canExpand && (
                        <button
                          type="button"
                          onClick={() => toggleExpand(row.chainId)}
                          aria-expanded={expanded}
                          aria-controls={expansionId}
                          aria-label={
                            expanded
                              ? `Collapse ${row.identity.name} block details`
                              : `Expand ${row.identity.name} block details`
                          }
                          className="inline-flex items-center justify-center text-[var(--text-tertiary)] hover:text-[var(--text-primary)]"
                        >
                          <ChevronDown
                            className={`w-3.5 h-3.5 transition-transform${expanded ? '' : ' -rotate-90'}`}
                            aria-hidden="true"
                          />
                        </button>
                      )}
                    </td>
                  </tr>
                  {expanded && canExpand && (
                    <tr id={expansionId}>
                      <td colSpan={9} className="px-3 pb-3">
                        {blocks.length > 0 ? (
                          <ChainBlockTable
                            chainId={row.chainId}
                            blocks={blocks}
                            now={now ?? Date.now()}
                            showUtc={showUtc}
                            onToggleUtc={toggleUtc}
                            coinbaseCounts={coinbasesByChain?.[row.chainId]}
                            caption={`Last ${blocks.length} blocks on ${row.identity.name}, newest first`}
                          />
                        ) : (
                          <p className="text-xs text-[var(--text-secondary)] py-2">
                            {staleChainModeText(row.identity.name)}
                          </p>
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>

      {deadCount > 0 && (
        <details
          className="border-t border-[var(--border-subtle)] px-3 py-2"
          onToggle={(e) => setDeadOpen((e.target as HTMLDetailsElement).open)}
        >
          <summary className="cursor-pointer list-none text-xs text-[var(--text-tertiary)]">
            {deadCount} chain{deadCount === 1 ? '' : 's'} have history but no live nodes — show
          </summary>
          <ul className="mt-2 space-y-1 text-xs text-[var(--text-tertiary)]">
            {deadList.map((d) => {
              const lastSeenText = d.lastSeen
                ? (() => {
                    const ms = now != null ? Math.max(0, now - Date.parse(d.lastSeen!)) : null;
                    return ms != null && Number.isFinite(ms) ? formatDurationHuman(ms) + ' ago' : d.lastSeen;
                  })()
                : 'no report ever recorded';
              return (
                <li key={d.chainId}>
                  {d.identity.name}
                  {d.identity.showIdSuffix ? ` #${d.chainId}` : ''} — No nodes in the last 15 minutes — last report{' '}
                  {lastSeenText}.
                </li>
              );
            })}
          </ul>
        </details>
      )}
    </section>
  );
}
