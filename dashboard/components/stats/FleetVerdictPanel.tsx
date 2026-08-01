'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, CircleOff, HelpCircle, TrendingDown } from 'lucide-react';
import {
  summariseChainLiveness,
  buildFleetVerdict,
  fleetVerdictLevelWord,
  buildAttentionList,
  groupAttentionEntries,
  groupUnmeasuredNodeReasons,
  notEvaluableChainLabels,
  type FleetChainEntry,
  type FleetNodeEntry,
  type FleetVerdictLevel,
  type AttentionEntry,
  type AttentionGroup,
} from '@/lib/fleet-verdict';
import { summariseFleet } from '@/lib/stats-underperformance';
import type { ChainLiveness } from '@/lib/stats-underperformance';
import { measureChainTipAge, type ChainTipAge } from '@/lib/chain-tip-age';
import type { Measured } from '@/lib/measured-contract';

export interface FleetVerdictPanelChainInput {
  chainId: number;
  chainLabel: string;
  liveness: ChainLiveness;
  livenessReason?: string;
  /** Count of currently-active nodes reporting on this chain right now —
   *  feeds the stalled-chain entry's "N nodes still report it" clause only,
   *  never re-derives liveness itself (Gate 0 already decided that). */
  activeNodeCount: number;
}

export interface FleetVerdictPanelProps {
  chains: FleetVerdictPanelChainInput[];
  /** Fleet-wide (every chain, not just the selected one) per-node verdicts —
   *  built via `resolveNodeVerdict`/`evaluateNode`, never re-derived here. */
  nodes: FleetNodeEntry[];
}

/**
 * #925 step 2 — the fleet verdict line + attention list, mounted ABOVE the
 * existing /stats layout. Purely additive: every other panel on the page is
 * untouched, and this component reuses `chainVerdictContext`/per-node
 * verdicts that already exist on the client (#918) rather than computing a
 * second definition of "stalled"/"failing".
 *
 * ── The one new fetch this component makes ──────────────────────────────
 * `chainVerdictContext`'s liveness is reused as-is, but its `tip` field goes
 * `unmeasured` once a chain has been stalled over an hour (the same guard
 * `blocksFresh`/`avg_block_time_ms` and the `blocks` WS channel's `recent`
 * window all share — see lib/stats-underperformance.ts and
 * app/api/v1/stats/chain-tip/route.ts's own doc comments). So the ONLY way
 * to state a stalled chain's tip AGE (the number this whole feature leads
 * with) is the unguarded `/api/v1/stats/chain-tip` route #923 added.
 * `ChainLivenessBanner` already fetches this per-chain for the single
 * drill-in view; this component fetches it too, but fleet-wide — scoped
 * ONLY to chains Gate 0 already says are `'stalled'` (typically 0-2 of the
 * fleet's ~11 fresh chains), never all of them, so this stays a handful of
 * requests, not an N-chain poll.
 */
export default function FleetVerdictPanel({ chains, nodes }: FleetVerdictPanelProps) {
  const stalledChainIds = useMemo(
    () =>
      chains
        .filter((c) => c.liveness === 'stalled')
        .map((c) => c.chainId)
        .sort((a, b) => a - b),
    [chains]
  );
  const stalledKey = stalledChainIds.join(',');

  const [tipAges, setTipAges] = useState<Record<number, Measured<ChainTipAge>>>({});
  useEffect(() => {
    if (stalledKey === '') {
      setTipAges({});
      return;
    }
    let cancelled = false;
    const ids = stalledKey.split(',').map(Number);
    const fetchAll = () => {
      Promise.all(
        ids.map((chainId) =>
          fetch(`/api/v1/stats/chain-tip?chainId=${chainId}`)
            .then((res) => (res.ok ? res.json() : null))
            .then((json) =>
              json?.success
                ? { chainId, row: json.data as { lastBlockNumber: number | null; lastBlockTs: string | null } }
                : null
            )
            .catch(() => null)
        )
      ).then((results) => {
        if (cancelled) return;
        const now = Date.now();
        const next: Record<number, Measured<ChainTipAge>> = {};
        for (const r of results) {
          if (!r) continue;
          next[r.chainId] = measureChainTipAge(
            { chainId: r.chainId, lastBlockNumber: r.row.lastBlockNumber, lastBlockTs: r.row.lastBlockTs },
            now
          );
        }
        setTipAges(next);
      });
    };
    fetchAll();
    // 30s — matches the route's own Cache-Control s-maxage=30, the same
    // cadence ChainLivenessBanner already polls this route at.
    const id = setInterval(fetchAll, 30_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [stalledKey]);

  const chainEntries: FleetChainEntry[] = useMemo(
    () =>
      chains.map((c) => ({
        chainId: c.chainId,
        chainLabel: c.chainLabel,
        liveness: c.liveness,
        livenessReason: c.livenessReason,
        activeNodeCount: c.activeNodeCount,
        tipAge: tipAges[c.chainId] ?? null,
      })),
    [chains, tipAges]
  );

  const chainSummary = useMemo(() => summariseChainLiveness(chains), [chains]);
  const nodeSummary = useMemo(() => summariseFleet(nodes.map((n) => n.verdict)), [nodes]);
  const verdict = useMemo(() => buildFleetVerdict(chainSummary, nodeSummary), [chainSummary, nodeSummary]);
  const attentionList = useMemo(() => buildAttentionList(chainEntries, nodes), [chainEntries, nodes]);
  // #955 R4 — chain × cause grouping: four near-identical frozen-Apothem
  // cards become one row with a count, expandable to every affected node.
  const attentionGroups = useMemo(() => groupAttentionEntries(attentionList), [attentionList]);
  // #955 R6 — the header's own count never visibly reconciled with the
  // verdict sentence's "N nodes failing" above it (measured live: 15
  // failing / 18 attention, no stated relationship — 18 = 3 STALLED chains
  // + 15 failing nodes, but the page never showed that arithmetic). Split
  // here so the two numbers in this SAME panel agree by construction.
  const attentionBreakdown = useMemo(() => {
    const chainCount = attentionList.filter((e) => e.kind === 'chain-stalled').length;
    return { chainCount, nodeCount: attentionList.length - chainCount };
  }, [attentionList]);
  const unmeasuredReasons = useMemo(() => groupUnmeasuredNodeReasons(nodes), [nodes]);
  const notEvaluableChains = useMemo(() => notEvaluableChainLabels(chainEntries), [chainEntries]);

  // Announce only LEVEL transitions (attention <-> incomplete <-> all-clear)
  // — never the sentence's own fluctuating counts (node churn, baseline
  // buckets filling in over the next few minutes), which can change on
  // nearly every ~10s WS push even when nothing meaningful happened. That
  // is exactly the ticking-Age-cell problem this codebase already solved
  // with `aria-live="off"` on the header's LIVE latency text (see
  // StatsPageContent.tsx) — a polite region on the whole sentence would
  // re-announce non-events constantly. The visible sentence itself carries
  // NO aria-live (a screen reader user tabs to it and reads the current
  // value on demand via its `aria-label`); only this sr-only span announces,
  // and only on a genuine category change. The attention list below is the
  // other half of the design doc's guidance ("announces only verdict
  // transitions ... never tick updates") — it gets its own live region,
  // scoped to additions/text so a newly-appearing exception is what's
  // actually spoken.
  //
  // #933: the announcement text is level-only — it MUST NOT carry
  // `verdict.sentence`'s counts. Captured live: the sentence at the moment
  // of the one transition this session ever made was "0 of 81 nodes at head
  // (81 unmeasured)" (the pre-baseline first render); the announcement then
  // never fires again because the level itself never changes again (it
  // stays ATTENTION), so that captured sentence is what a screen reader
  // user hears forever after — by the time anyone checks, the visible line
  // has moved on to "35 of 81 nodes at head (46 unmeasured)" while the
  // announcement still claims a near-total outage. Freezing a stale count
  // is strictly worse than omitting the count: the level word alone
  // ("attention needed" / "not fully measured" / "all clear") is exactly as
  // true the moment it's read as it will ever be, because it only changes
  // when this effect fires again. A screen reader user who wants the live
  // count reads it on demand from the visible line's `aria-label` (set
  // above), the same on-demand mechanism this component already uses to
  // keep the sentence itself out of a constantly-retriggering live region.
  const prevLevelRef = useRef<FleetVerdictLevel | null>(null);
  const [announcement, setAnnouncement] = useState('');
  useEffect(() => {
    if (prevLevelRef.current !== null && prevLevelRef.current !== verdict.level) {
      setAnnouncement(`Fleet verdict changed to ${fleetVerdictLevelWord(verdict.level).toLowerCase()}.`);
    }
    prevLevelRef.current = verdict.level;
  }, [verdict.level]);

  const levelIcon =
    verdict.level === 'attention' ? (
      <AlertTriangle className="w-5 h-5 shrink-0 text-[var(--critical)] mt-0.5" aria-hidden="true" />
    ) : verdict.level === 'incomplete' ? (
      <HelpCircle className="w-5 h-5 shrink-0 text-[var(--text-muted)] mt-0.5" aria-hidden="true" />
    ) : (
      <CheckCircle2 className="w-5 h-5 shrink-0 text-[var(--success)] mt-0.5" aria-hidden="true" />
    );

  return (
    <section aria-label="Fleet verdict" className="card-xdc space-y-3">
      {/* Transition-only announcer — see the long comment above. */}
      <span className="sr-only" role="status" aria-live="polite">
        {announcement}
      </span>

      <div
        role="group"
        aria-label={`Fleet verdict: ${fleetVerdictLevelWord(verdict.level)}. ${verdict.sentence}`}
        className="flex items-start gap-2.5"
      >
        {levelIcon}
        <p className="text-sm leading-snug">
          <strong className="font-medium text-[var(--text-primary)]">{fleetVerdictLevelWord(verdict.level)}</strong>
          <span className="text-[var(--text-secondary)]"> — {verdict.sentence}</span>
        </p>
      </div>

      {(unmeasuredReasons.length > 0 || notEvaluableChains.length > 0) && (
        <details className="text-xs text-[var(--text-tertiary)] pl-7">
          <summary className="cursor-pointer select-none">Why isn&rsquo;t everything measured?</summary>
          <ul className="mt-1.5 space-y-0.5 list-disc list-inside">
            {notEvaluableChains.map((label) => (
              <li key={`chain-unknown-${label}`}>
                {label}: chain liveness not measured — blocksFresh is absent from its network summary (Gate 0 not
                wired for this chain).
              </li>
            ))}
            {unmeasuredReasons.map((r) => (
              <li key={r.reason}>
                {r.count} node{r.count === 1 ? '' : 's'}: {r.reason}
              </li>
            ))}
          </ul>
        </details>
      )}

      <div>
        <h2 className="text-xs font-medium uppercase tracking-wide text-[var(--text-tertiary)] mb-1.5">
          Attention
          {attentionList.length > 0 && (
            <span className="normal-case font-normal">
              {' '}
              ({attentionList.length}
              {attentionBreakdown.chainCount > 0 && attentionBreakdown.nodeCount > 0
                ? ` — ${attentionBreakdown.chainCount} chain${attentionBreakdown.chainCount === 1 ? '' : 's'} + ${
                    attentionBreakdown.nodeCount
                  } node${attentionBreakdown.nodeCount === 1 ? '' : 's'}`
                : ''}
              )
            </span>
          )}
        </h2>
        {/* aria-relevant="additions text": a new exception appearing (a
            chain entering STALLED, a node starting to FAIL) is announced;
            an unchanged, already-rendered row is not re-read every ~10s WS
            tick because its DOM text hasn't changed and React won't touch
            it (stable `key`s per entry). */}
        <div aria-live="polite" aria-relevant="additions text">
          {attentionList.length === 0 ? (
            <p className="text-sm text-[var(--success)] flex items-center gap-1.5">
              <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
              {verdict.level === 'all-clear'
                ? 'No exceptions — every measured chain is live and every measured node is at head.'
                : 'No exceptions among what has been measured so far.'}
            </p>
          ) : (
            // #955 R4: grouped by chain × cause — a group's `key` never
            // includes a count, so an existing row's position is stable
            // while only its count changes during churn; a genuinely new
            // group is inserted at its own stable (kind, chainId, cause)
            // position rather than reshuffling the rows already on screen.
            <ul className="space-y-2">
              {attentionGroups.map((group) => (
                <AttentionGroupRow key={group.key} group={group} />
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}

function attentionIcon(kind: AttentionEntry['kind']) {
  return kind === 'node-offline' ? CircleOff : kind === 'node-degraded' ? TrendingDown : AlertTriangle;
}

/**
 * One attention row — a single entry renders exactly as before (unchanged
 * for the common single-chain-stalled-entry case); a group of >1 renders
 * the shared cause once with a count, and expands (nested `<details>`,
 * never a second click needed to reach any one node — #955 R4's "every
 * affected node must stay reachable") to every member's own headline+detail.
 */
function AttentionGroupRow({ group }: { group: AttentionGroup }) {
  const Icon = attentionIcon(group.kind);
  const colorClass = group.severity === 'critical' ? 'text-[var(--critical)]' : 'text-[var(--warning)]';

  if (group.count === 1) {
    const entry = group.entries[0]!;
    return (
      <li className="rounded-xl border border-[var(--border-subtle)] px-3 py-2">
        {/* `<details open>`, never `title=`: the mechanism explanation is
            always visible by default (readable without any interaction at
            all — the strongest form of "without a mouse"), while still being
            a real `<details>` element so it can be collapsed/reopened via
            keyboard or touch, matching the design's explicit "tap-to-expand
            <details>, not title=" requirement. */}
        <details open>
          <summary className={`cursor-pointer select-none flex items-center gap-2 text-sm font-medium ${colorClass}`}>
            <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
            {entry.headline}
          </summary>
          <p className="mt-1 pl-6 text-xs text-[var(--text-secondary)]">{entry.detail}</p>
        </details>
      </li>
    );
  }

  return (
    <li className="rounded-xl border border-[var(--border-subtle)] px-3 py-2">
      <details open>
        <summary className={`cursor-pointer select-none flex items-center gap-2 text-sm font-medium ${colorClass}`}>
          <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
          {group.headline}
        </summary>
        <ul className="mt-1.5 pl-6 space-y-1.5">
          {group.entries.map((entry) => (
            <li key={entry.key} className="text-xs text-[var(--text-secondary)]">
              <span className="font-medium text-[var(--text-primary)]">{entry.nodeName ?? entry.chainLabel}</span>
              {' — '}
              {entry.detail}
            </li>
          ))}
        </ul>
      </details>
    </li>
  );
}
