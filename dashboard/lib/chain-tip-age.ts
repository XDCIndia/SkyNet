/**
 * Chain-level stalled banner — pure helpers (#913, closing item "no
 * chain-level stalled banner").
 *
 * Phase 3 shipped Gate 0 (`deriveChainLiveness`, lib/stats-underperformance.ts)
 * and #918 wired it, so *per-node* verdicts on a dead chain correctly read
 * `unmeasured` instead of `at-head`. But nothing on the page told a viewer
 * the CHAIN was dead — a user on `/stats?net=5151` saw a structurally normal
 * page while the chain had not produced a block in over 40 hours (measured
 * live at write time: 44.5h, chain still stalled — see the route's own doc
 * comment). This module builds that chain-level presentation.
 *
 * ── Reuses Gate 0, never re-derives it ──────────────────────────────────
 * `ChainLiveness` ('live' | 'stalled' | 'unknown') is consumed exactly as
 * `buildChainVerdictContext` already computes it — this module takes it as
 * an input, never recomputes staleness from a second rule. Two disagreeing
 * definitions of "stalled" would be a worse bug than none (the epic's own
 * framing).
 *
 * ── Why a NEW data source is needed for the age number ──────────────────
 * The `blocks` WS channel's per-chain `recent` window and
 * `v_stats_network.blocks_fresh`/`avg_block_time_ms` are ALL computed under
 * the same guard: `first_seen_at >= NOW() - INTERVAL '1 hour'`
 * (schema-skynet.sql, `v_stats_network`'s `recent_blocks` CTE and
 * `v_stats_charts`). The moment a chain has been stalled for more than an
 * hour, that guard excludes its last block entirely — `blocks.recent[chainId]`
 * goes empty and `chainStalledReason`'s tip timestamp is `null`, so the
 * existing per-node wiring can say "stalled" but not "for how long". Tip AGE
 * — the number this banner leads with — therefore has to come from an
 * UNGUARDED read of `skynet.stats_blocks` (see
 * `app/api/v1/stats/chain-tip/route.ts`): `max(number)` / the `block_ts` of
 * that row, with no freshness window at all. That is a read-only aggregate
 * query, not a new writer.
 *
 * ── Two distinct "can't show a number" causes, never collapsed ──────────
 * `measureChainTipAge` returns `Measured<ChainTipAge>` (lib/measured-
 * contract.ts's own contract, not a third shape): unmeasured when
 * `stats_blocks` has literally zero rows for the chain ("no blocks have ever
 * been recorded"), which is a DIFFERENT fact from a chain that has a real,
 * resolvable, merely-old tip. `deriveChainBannerState` below keeps that
 * distinction all the way to the render layer as two different `kind`s
 * (`no-blocks-recorded` vs `stalled`), alongside `loading`/`error` for the
 * fetch itself and `unknown` for a chain whose Gate-0 signal was never
 * wired — five states, never merged into "loading" or into each other.
 *
 * ── The staleness "threshold" is not invented ───────────────────────────
 * The live/stalled boundary is Gate 0's already-justified 1-hour guard,
 * reused, not reinvented, here. Where this module DOES add a bound
 * (`multipleOfPeriod`, "how many block-periods has this chain missed") it is
 * derived from that SAME chain's own historical inter-block interval,
 * computed by the route over that chain's last ~30 blocks with no freshness
 * window — never a constant asserted to hold across chains whose periods
 * differ by 1000x (2s vs multi-minute testnets in this fleet).
 */

import { measuredValue, unmeasured, type Measured } from './measured-contract';
import type { ChainLiveness } from './stats-underperformance';

export interface ChainTipAge {
  blockNumber: number;
  /** ISO timestamp of that block. */
  blockTs: string;
  /** now - blockTs, clamped to >= 0 (defends against clock skew). */
  ageMs: number;
}

/** Raw shape of one row from the chain-tip route/query — unguarded, so it
 *  is populated even for a chain stalled for days, unlike the WS `blocks`
 *  channel's `recent` window. */
export interface ChainTipRow {
  chainId: number;
  lastBlockNumber: number | null;
  lastBlockTs: string | null;
  /** Median inter-block interval over the chain's own last ~30 blocks,
   *  computed with no freshness guard — null when fewer than 2 usable
   *  intervals exist (never fabricated). */
  historicalPeriodMs: number | null;
}

/**
 * Pure: turns one unguarded DB row into a `Measured<ChainTipAge>`. Unmeasured
 * (with a reason naming the actual cause) when the chain has no blocks at
 * all — never a fabricated `ageMs: 0` (which would read as "just produced a
 * block", the opposite of the truth) or a silent `null` with no explanation.
 *
 * Takes only the tip-identity subset of `ChainTipRow` (`historicalPeriodMs`
 * is irrelevant to whether/how-old the tip is) so callers don't have to
 * thread a field this function never reads.
 */
export function measureChainTipAge(
  row: Pick<ChainTipRow, 'chainId' | 'lastBlockNumber' | 'lastBlockTs'>,
  nowMs: number
): Measured<ChainTipAge> {
  if (row.lastBlockNumber == null || row.lastBlockTs == null) {
    return unmeasured<ChainTipAge>(
      `no blocks have ever been recorded for chain ${row.chainId} in skynet.stats_blocks`
    );
  }
  const blockTsMs = Date.parse(row.lastBlockTs);
  if (!Number.isFinite(blockTsMs)) {
    return unmeasured<ChainTipAge>(
      `chain ${row.chainId}'s last recorded block timestamp could not be parsed`
    );
  }
  return measuredValue({
    blockNumber: row.lastBlockNumber,
    blockTs: row.lastBlockTs,
    ageMs: Math.max(0, nowMs - blockTsMs),
  });
}

// ---------------------------------------------------------------------------
// Banner state — five terminal kinds, never collapsed into each other.
// ---------------------------------------------------------------------------

export type ChainBannerState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  /** Distinct from `stalled`: this chain has NEVER produced a block this
   *  system recorded — not "went quiet", but "nothing to reference at all". */
  | { kind: 'no-blocks-recorded'; reason: string }
  /** Gate 0 (`ChainLiveness`) was never wired for this chain (blocksFresh
   *  absent) — deliberately distinct from both `loading` and `live`; a
   *  caller must not read silence as "confirmed healthy". */
  | { kind: 'unknown' }
  | { kind: 'live'; tipAgeMs: number }
  | {
      kind: 'stalled';
      tipAgeMs: number;
      blockNumber: number;
      /** This chain's OWN historical inter-block interval — null when it
       *  cannot be measured (fewer than 2 usable intervals ever recorded).
       *  Never a cross-chain constant. */
      historicalPeriodMs: number | null;
      /** tipAgeMs / historicalPeriodMs, null whenever the period itself is
       *  null — "how many of this chain's own block periods have been
       *  missed", never expressed against another chain's cadence. */
      missedPeriods: number | null;
    };

/**
 * Combine the fetch lifecycle, Gate 0's liveness (reused, not re-derived),
 * and the unguarded tip-age measurement into one rendered state.
 *
 * Priority order, matching lib/data-state.ts's `deriveListDataState`
 * convention (loading beats everything, then error, then the "nothing to
 * measure" case, then the real states) — a caller checking `!loading` before
 * consulting `tipAge` can never reach a false "live" conclusion before the
 * fetch resolves, which is the exact defect class lib/data-state.ts exists
 * to retire.
 */
export function deriveChainBannerState(input: {
  loading: boolean;
  error: string | null;
  liveness: ChainLiveness;
  tipAge: Measured<ChainTipAge> | null;
  /** This chain's own historical inter-block interval (route-computed,
   *  unguarded) — null when it cannot be measured. Only consulted for the
   *  `stalled` branch; ignored otherwise. */
  historicalPeriodMs?: number | null;
}): ChainBannerState {
  if (input.loading) return { kind: 'loading' };
  if (input.error) return { kind: 'error', message: input.error };
  if (!input.tipAge || !input.tipAge.measured) {
    return {
      kind: 'no-blocks-recorded',
      reason: input.tipAge?.reason ?? 'no blocks have ever been recorded for this chain',
    };
  }
  if (input.liveness === 'unknown') return { kind: 'unknown' };
  if (input.liveness === 'live') return { kind: 'live', tipAgeMs: input.tipAge.value.ageMs };

  // liveness === 'stalled'.
  const historicalPeriodMs = input.historicalPeriodMs ?? null;
  const tipAgeMs = input.tipAge.value.ageMs;
  const missedPeriods = historicalPeriodMs != null && historicalPeriodMs > 0 ? tipAgeMs / historicalPeriodMs : null;
  return {
    kind: 'stalled',
    tipAgeMs,
    blockNumber: input.tipAge.value.blockNumber,
    historicalPeriodMs,
    missedPeriods,
  };
}

// ---------------------------------------------------------------------------
// Formatting — pure, no Date.now() (nowMs/ageMs always passed in).
// ---------------------------------------------------------------------------

/** "44h 30m" / "3m 12s" / "12s" — coarse, human, no seconds once >= 1h (a
 *  banner reporting a multi-day stall does not need second-level precision). */
export function formatDurationHuman(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) {
    const seconds = totalSeconds % 60;
    return seconds > 0 ? `${totalMinutes}m ${seconds}s` : `${totalMinutes}m`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (totalHours < 48) {
    return minutes > 0 ? `${totalHours}h ${minutes}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}

/**
 * "~80,214x this chain's own ~2.0s block period" — omitted (returns null)
 * whenever the period itself is unmeasured, never rendered against a
 * fabricated or borrowed number.
 */
export function formatMissedPeriods(missedPeriods: number | null, historicalPeriodMs: number | null): string | null {
  if (missedPeriods == null || historicalPeriodMs == null || historicalPeriodMs <= 0) return null;
  const periodSeconds = historicalPeriodMs / 1000;
  const periodText = periodSeconds >= 10 ? `${Math.round(periodSeconds)}s` : `${periodSeconds.toFixed(1)}s`;
  return `~${Math.round(missedPeriods).toLocaleString()}x this chain's own ~${periodText} block period`;
}
