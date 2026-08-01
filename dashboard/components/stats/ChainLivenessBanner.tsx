'use client';

import { useEffect, useState } from 'react';
import { AlertTriangle, CircleOff, HelpCircle } from 'lucide-react';
import {
  measureChainTipAge,
  deriveChainBannerState,
  formatDurationHuman,
  formatMissedPeriods,
} from '@/lib/chain-tip-age';
import type { ChainLiveness } from '@/lib/stats-underperformance';

export interface ChainLivenessBannerProps {
  chainId: number;
  chainLabel: string;
  /**
   * Gate 0's own verdict for this chain (`chainVerdictContext[chainId]
   * .liveness` in StatsPageContent, built by `buildChainVerdictContext` /
   * `deriveChainLiveness` in lib/stats-underperformance.ts). Passed in, never
   * recomputed here — this component adds ONE new signal (the unguarded tip
   * age from `/api/v1/stats/chain-tip`), not a second definition of
   * "stalled".
   */
  liveness: ChainLiveness;
}

interface ChainTipApiData {
  lastBlockNumber: number | null;
  lastBlockTs: string | null;
  historicalPeriodMs: number | null;
}

/**
 * The chain-level stalled banner (#913 — closing item "no chain-level
 * stalled banner"). Phase 3 shipped Gate 0 and #918 wired it so per-node
 * verdicts on a dead chain read `unmeasured` instead of healthy — but
 * nothing told a viewer the CHAIN itself was dead. A user on `/stats?net=
 * 5151` saw 12 structurally-normal-looking rows on a chain that had not
 * produced a block in over 40 hours (measured live: 44.5h at write time,
 * still stalled). This renders the missing chain-level state, leading with
 * tip AGE (the number that actually catches this) rather than block height.
 *
 * Five states, shape+text distinct for every one — never colour alone, and
 * `title` is never the only way to read the reason (that exact criticism was
 * upheld against this page this week: a title-only tooltip is undiscoverable
 * on touch and without hovering):
 *   - loading             — fetch in flight; a neutral "checking" line, NOT
 *                            silence (silence during load is the exact
 *                            /alerts "All clear before the fetch resolved"
 *                            defect class lib/data-state.ts exists to retire).
 *   - error                — the tip-age fetch failed; visible, role="alert".
 *   - no-blocks-recorded   — `skynet.stats_blocks` has ZERO rows for this
 *                            chain, ever. Distinct from `stalled`: there is
 *                            no historical tip to reference at all, not a
 *                            merely-old one.
 *   - unknown              — Gate 0 itself was never wired for this chain
 *                            (blocksFresh absent). Distinct from both
 *                            `loading` and `live` — silence must never read
 *                            as "confirmed healthy".
 *   - live                 — renders nothing, the same "exceptions-only"
 *                            convention as every other badge on this page
 *                            (FlagsCell's own doc comment: an empty render is
 *                            itself meaningful once the state is genuinely
 *                            confirmed nominal).
 *   - stalled              — the prominent case. Headline leads with tip AGE
 *                            (formatDurationHuman), not block height; the
 *                            block number and (when this chain's own
 *                            historical block period is measurable) a
 *                            missed-periods description follow.
 */
export default function ChainLivenessBanner({ chainId, chainLabel, liveness }: ChainLivenessBannerProps) {
  const [data, setData] = useState<ChainTipApiData | null>(null);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setFetchError(null);
    const fetchTip = () => {
      fetch(`/api/v1/stats/chain-tip?chainId=${chainId}`)
        .then((res) => res.json())
        .then((json) => {
          if (cancelled) return;
          if (!json.success) throw new Error(json.error || 'request failed');
          setData({
            lastBlockNumber: json.data.lastBlockNumber ?? null,
            lastBlockTs: json.data.lastBlockTs ?? null,
            historicalPeriodMs: json.data.historicalPeriodMs ?? null,
          });
        })
        .catch((err) => {
          if (cancelled) return;
          setFetchError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    };
    fetchTip();
    // 30s refresh — matches the route's own Cache-Control s-maxage=30;
    // a stalled chain does not need faster polling than that to stay honest.
    const id = setInterval(fetchTip, 30_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [chainId]);

  const tipAge = data ? measureChainTipAge({ chainId, lastBlockNumber: data.lastBlockNumber, lastBlockTs: data.lastBlockTs }, Date.now()) : null;
  const state = deriveChainBannerState({
    loading,
    error: fetchError,
    liveness,
    tipAge,
    historicalPeriodMs: data?.historicalPeriodMs ?? null,
  });

  if (state.kind === 'live') return null; // silent nominal case (exceptions-only, same as FlagsCell)

  if (state.kind === 'loading') {
    return (
      <div className="flex items-center gap-2 text-xs text-[var(--text-tertiary)]">
        <span className="inline-block w-3 h-3 border-2 border-[var(--text-tertiary)] border-t-transparent rounded-full animate-spin" aria-hidden="true" />
        Checking {chainLabel}&rsquo;s chain freshness&hellip;
      </div>
    );
  }

  if (state.kind === 'error') {
    return (
      <div
        role="alert"
        className="flex items-center gap-2 rounded-xl border border-dashed border-[var(--border-subtle)] px-3 py-2 text-xs text-[var(--text-muted)]"
      >
        <HelpCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
        Couldn&rsquo;t check {chainLabel}&rsquo;s chain freshness &mdash; {state.message}
      </div>
    );
  }

  if (state.kind === 'unknown') {
    return (
      <div
        role="status"
        title="blocksFresh was not present on this chain's network summary — Gate 0 has not been wired for it, which is distinct from a confirmed-live chain"
        className="flex items-center gap-2 rounded-xl border border-dotted border-[var(--border-subtle)] px-3 py-2 text-xs text-[var(--text-muted)]"
      >
        <HelpCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
        Chain liveness not measured for {chainLabel}
      </div>
    );
  }

  if (state.kind === 'no-blocks-recorded') {
    return (
      <div
        role="alert"
        className="flex items-center gap-2 rounded-xl border border-dashed border-[var(--warning)] bg-[var(--warning)]/10 px-3 py-2.5 text-sm text-[var(--warning)]"
      >
        <CircleOff className="w-4 h-4 shrink-0" aria-hidden="true" />
        <span>
          <strong className="font-medium">No blocks recorded</strong> for {chainLabel} &mdash; {state.reason}.
        </span>
      </div>
    );
  }

  // state.kind === 'stalled' — the prominent case.
  const ageText = formatDurationHuman(state.tipAgeMs);
  const missedText = formatMissedPeriods(state.missedPeriods, state.historicalPeriodMs);
  const exactTs = tipAge && tipAge.measured ? tipAge.value.blockTs : null;

  return (
    <div
      role="alert"
      title={exactTs ? `Last block observed at ${exactTs}` : undefined}
      className="flex items-start gap-3 rounded-xl border-2 border-solid border-[var(--critical)] bg-[var(--critical)]/10 px-4 py-3"
    >
      <AlertTriangle className="w-5 h-5 shrink-0 text-[var(--critical)] mt-0.5" aria-hidden="true" />
      <div className="space-y-0.5">
        <p className="text-sm font-medium text-[var(--critical)]">
          {chainLabel} stalled &mdash; last block {ageText} ago
        </p>
        <p className="text-xs text-[var(--text-secondary)]">
          Tip is block #{state.blockNumber.toLocaleString()}. No fresh block has passed the 1-hour freshness
          guard, so per-node lag cannot be evaluated against this chain (every node below reads Unmeasured, not
          healthy).
          {missedText ? ` This is ${missedText}.` : ''}
        </p>
        {/* #955 R5: the consensus panel, Recent Blocks and block propagation
            panel are not rendered at all while this chain reads stalled
            (see StatsPageContent.tsx's `chartChainStalled` gate) — each
            would otherwise restate this exact fact as absence (three
            "Unmeasured" tiles, an empty Recent Blocks card, "no propagation
            reports"). One line here, naming what and why, replaces all of
            that rather than reorganising it by measurability. */}
        <p className="text-xs text-[var(--text-tertiary)]">
          Consensus telemetry, recent blocks and propagation are suspended while this chain is down — none of
          them have anything to add beyond this banner.
        </p>
      </div>
    </div>
  );
}
