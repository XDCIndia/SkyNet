/**
 * Pure helpers backing the Recent Blocks panel (#916 revamp, #936 compact
 * redesign, refs #913/#925). This project's vitest runs in 'node' (no
 * jsdom) — same precedent as lib/stats-row.ts / lib/stats-underperformance.ts:
 * real logic lives here as pure, directly-testable functions rather than
 * inline in the component.
 *
 * #936 folds fleet mode into the chain board (components/stats/ChainBoard.tsx
 * owns that now) and collapses chain mode from an always-open 15-row table
 * to a tip line + derived window summary + an opt-in `<details>` table. The
 * fleet-mode-only `fleetChainIds` union from the #916 pass has no caller left
 * after that fold and was removed rather than kept as dead code.
 */

import { getChainConfig } from './chains';
import { isZeroAddress } from './xdpos-panel';
import type { StatsRecentBlock } from './hooks/useWebSocket';

// -----------------------------------------------------------------------
// Age formatting — shared by the tip line and the expanded table's Age
// column.
// -----------------------------------------------------------------------

/** Ticking age label: seconds under a minute, then m s, then h m. */
export function formatAge(ageSec: number): string {
  const s = Math.max(0, Math.floor(ageSec));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

/** `blockTs` preferred, `firstSeenAt` fallback — the panel's long-standing
 *  precedence for "when did this block happen". Exported so both the
 *  per-row Age cell and the window-summary helpers below share one
 *  definition instead of two. */
export function blockTimeMs(blockTs: string | null, firstSeenAt: string | null): number | null {
  const seen = blockTs ?? firstSeenAt;
  if (!seen) return null;
  const ms = new Date(seen).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/** `HH:MM:SS` in UTC — log-correlation format for the Age/UTC header toggle. */
export function formatUtcClock(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

/** Age (or UTC clock) text for a table cell — no trailing words, matches the
 *  compact column format. `—` when neither timestamp is present. */
export function ageOrUtcText(
  blockTs: string | null,
  firstSeenAt: string | null,
  nowMs: number,
  showUtc: boolean
): string {
  const ms = blockTimeMs(blockTs, firstSeenAt);
  if (ms == null) return '—';
  if (showUtc) return formatUtcClock(ms);
  const ageSec = (nowMs - ms) / 1000;
  return Number.isFinite(ageSec) ? formatAge(ageSec) : '—';
}

/** Age text for the tip *line* (a sentence, not a table cell) — `"2s ago"`
 *  in relative mode, the bare UTC clock when the shared Age/UTC toggle is on
 *  (a clock reads fine without "ago"). `—` when unmeasurable. */
export function formatTipAge(
  blockTs: string | null,
  firstSeenAt: string | null,
  nowMs: number,
  showUtc: boolean
): string {
  const ms = blockTimeMs(blockTs, firstSeenAt);
  if (ms == null) return '—';
  if (showUtc) return formatUtcClock(ms);
  const ageSec = (nowMs - ms) / 1000;
  return Number.isFinite(ageSec) ? `${formatAge(ageSec)} ago` : '—';
}

// -----------------------------------------------------------------------
// Seen (observation lag) — #916 §5.1/§6.5, tightened by #936 step 3.
// -----------------------------------------------------------------------

export interface SeenLag {
  text: string;
  title: string;
}

/** Signed observation lag in seconds (`firstSeenAt − blockTs`), or `null`
 *  when either timestamp is absent/unparseable. Positive = observed after
 *  the block's own timestamp (ordinary propagation delay). Negative is
 *  physically impossible — SkyNet cannot observe a block before it was
 *  produced — so it is always node clock skew, never "fast propagation".
 *  Exported (not clamped/formatted) so both `computeSeenLag` (one row) and
 *  `computeWindowSummary` (the whole window's median/max) share one
 *  definition of "raw lag" and one definition of "skewed". */
export function rawSeenLagSec(blockTs: string | null, firstSeenAt: string | null): number | null {
  if (blockTs == null || firstSeenAt == null) return null;
  const blockMs = new Date(blockTs).getTime();
  const seenMs = new Date(firstSeenAt).getTime();
  if (!Number.isFinite(blockMs) || !Number.isFinite(seenMs)) return null;
  return (seenMs - blockMs) / 1000;
}

/** `+0.2s` under 10s (one decimal), `+12s` at/above 10s (whole seconds). Only
 *  ever called with a non-negative lag — negative lag renders as `skew`
 *  instead, never as a formatted negative number. */
function formatLagSec(sec: number): string {
  return sec < 10 ? `+${sec.toFixed(1)}s` : `+${Math.round(sec)}s`;
}

/**
 * Observation lag for one block, formatted for a table/tip-line cell:
 *   - either timestamp null -> `—` with a title naming which side is absent
 *     (never collapsed into one generic reason — the two causes are
 *     distinguishable and the copy says which one it is).
 *   - ANY negative lag -> `skew` (#936 step 3: the earlier `< −1s` guard let
 *     −0.69s/−0.64s — real, measured, live chain-average lag on 27193/24681
 *     — through as a plausible-looking negative propagation number; a
 *     negative lag is never a measurement, it is always clock skew).
 *   - `>= 0` -> formatted lag (`formatLagSec`).
 */
export function computeSeenLag(blockTs: string | null, firstSeenAt: string | null): SeenLag {
  if (blockTs == null) {
    return { text: '—', title: 'Producer timestamp not reported — observation lag unmeasurable.' };
  }
  if (firstSeenAt == null) {
    return { text: '—', title: 'Ingest time not recorded — observation lag unmeasurable.' };
  }
  const lagSec = rawSeenLagSec(blockTs, firstSeenAt);
  if (lagSec == null) {
    return { text: '—', title: 'Observation lag unmeasurable.' };
  }
  if (lagSec < 0) {
    return {
      text: 'skew',
      title:
        "Block timestamp is ahead of when SkyNet first observed it — physically impossible to observe, so this is node clock skew, not negative propagation.",
    };
  }
  const text = formatLagSec(lagSec);
  return { text, title: `Observed ${text} after the block's own reported timestamp.` };
}

// -----------------------------------------------------------------------
// Window summary (#936 step 1) — the collapsed panel's replacement for 14
// hidden rows: span, cadence, producer count, and the Seen distribution
// (median + max — the thing that keeps collapsing from hiding the only
// column that varies).
// -----------------------------------------------------------------------

export interface WindowSummary {
  /** `"15 blocks / 30s"`, or just `"15 blocks"` when fewer than 2 blocks in
   *  the window have a measurable timestamp. */
  spanText: string;
  /** `"~2.0s cadence"` — median inter-block gap. `null` (omitted from the
   *  line) when the window has fewer than 5 blocks or fewer than 2
   *  measurable gaps: never inferred from a single gap. */
  cadenceText: string | null;
  /** `"4 producers"`. `null` when no block in the window reports a miner. */
  producersText: string | null;
  /** `"seen median +0.2s, max +5.0s"`, with a `(...excluded — clock skew)`
   *  suffix when some rows were skewed, or the honest unmeasurable reason
   *  when no row in the window has a usable (non-skewed, measurable) lag. */
  seenText: string;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

/**
 * Derive the collapsed window-summary line's parts from the 15-block window
 * already in hand — zero payload change, all four facts computed from
 * fields the blocks payload already carries.
 *
 * Skewed rows (`rawSeenLagSec < 0`, see `computeSeenLag`'s doc comment) are
 * counted and named, but excluded from the median/max computation — #936
 * step 3's requirement that skewed samples never poison the summary into
 * looking like unusually fast propagation.
 */
export function computeWindowSummary(blocks: readonly StatsRecentBlock[]): WindowSummary | null {
  if (blocks.length === 0) return null;

  const times = blocks
    .map((b) => blockTimeMs(b.blockTs, b.firstSeenAt))
    .filter((t): t is number => t != null);
  let spanText = `${blocks.length} block${blocks.length === 1 ? '' : 's'}`;
  if (times.length >= 2) {
    const spanSec = Math.round((Math.max(...times) - Math.min(...times)) / 1000);
    spanText += ` / ${spanSec}s`;
  }

  let cadenceText: string | null = null;
  if (blocks.length >= 5 && times.length >= 2) {
    const sorted = [...times].sort((a, b) => a - b);
    const gaps: number[] = [];
    for (let i = 1; i < sorted.length; i++) {
      gaps.push((sorted[i]! - sorted[i - 1]!) / 1000);
    }
    if (gaps.length >= 2) {
      cadenceText = `~${median(gaps).toFixed(1)}s cadence`;
    }
  }

  const producers = new Set(blocks.map((b) => b.miner).filter((m): m is string => !!m));
  const producersText = producers.size > 0 ? `${producers.size} producer${producers.size === 1 ? '' : 's'}` : null;

  const lags: number[] = [];
  let skewedCount = 0;
  for (const b of blocks) {
    const lag = rawSeenLagSec(b.blockTs, b.firstSeenAt);
    if (lag == null) continue;
    if (lag < 0) {
      skewedCount += 1;
      continue;
    }
    lags.push(lag);
  }

  let seenText: string;
  if (lags.length > 0) {
    seenText = `seen median ${formatLagSec(median(lags))}, max ${formatLagSec(Math.max(...lags))}`;
    if (skewedCount > 0) {
      seenText += ` (${skewedCount} block${skewedCount === 1 ? '' : 's'} excluded — clock skew)`;
    }
  } else if (skewedCount > 0) {
    seenText = `seen not measured — clock skew on all ${skewedCount} measured block${skewedCount === 1 ? '' : 's'}`;
  } else {
    seenText = 'seen not measured — block or ingest timestamps missing';
  }

  return { spanText, cadenceText, producersText, seenText };
}

/** Joins a `WindowSummary`'s parts into the single rendered line, e.g.
 *  `"15 blocks / 30s · ~2.0s cadence · 4 producers · seen median +0.2s, max +5.0s"`. */
export function formatWindowSummaryLine(summary: WindowSummary): string {
  return [summary.spanText, summary.cadenceText, summary.producersText, summary.seenText]
    .filter((s): s is string => !!s)
    .join(' · ');
}

// -----------------------------------------------------------------------
// §5.1/§6.6 — Producer correlation chip.
// -----------------------------------------------------------------------

export interface ProducerChip {
  /** e.g. `×9`; null when no monitored node shares this coinbase. */
  label: string | null;
  title: string | null;
}

/**
 * Correlation chip for a block's `miner`: counts recently-reporting
 * monitored nodes on this chain whose configured coinbase matches
 * (case-insensitive — `coinbaseCounts` keys are already lower-cased by
 * `coinbaseShareCountsByChain`). No match renders NO chip — silence, not a
 * claim: a monitored node that went stale more than STATS_STALE_NODE_MINUTES
 * ago is invisible to this check (the nodes payload is stale-filtered
 * server-side), so "no match" cannot be flattened into "external producer".
 *
 * `miner === 0x0000…0000` (the non-sealed-block sentinel) never earns a
 * chip (#935): `coinbaseCounts` already excludes the zero address (see
 * `coinbaseShareCounts`), so this would resolve to no match on its own, but
 * the explicit guard makes the exclusion hold even if that upstream map's
 * filtering ever regresses — defence in depth, not the only line of defense.
 */
export function producerChip(
  miner: string | null,
  coinbaseCounts: Record<string, number> | undefined
): ProducerChip {
  if (!miner || isZeroAddress(miner) || !coinbaseCounts) return { label: null, title: null };
  const count = coinbaseCounts[miner.toLowerCase()];
  if (!count || count < 1) return { label: null, title: null };
  return {
    label: `×${count}`,
    title: `Matches the configured coinbase of ${count} recently-reporting monitored node${
      count === 1 ? '' : 's'
    } on this network — a shared etherbase, not a unique node identity.`,
  };
}

// -----------------------------------------------------------------------
// §5.1/§6.4/§9 step 3 — explorer deep-links.
// -----------------------------------------------------------------------

export interface BlockLink {
  href: string | null;
  ariaLabel: string | null;
}

/** Trimmed explorer base URL for a chain, or null. Gated STRICTLY on
 *  `getChainConfig(chainId).explorerBaseUrl` — never fabricated. Only chains
 *  50 and 51 currently declare one. */
export function explorerBaseUrl(chainId: number): string | null {
  const base = getChainConfig(chainId).explorerBaseUrl;
  return base ? base.replace(/\/+$/, '') : null;
}

/** Explorer host for a chain's header link (e.g. "xdcscan.com"), or null. */
export function explorerHost(chainId: number): string | null {
  const base = explorerBaseUrl(chainId);
  return base ? base.replace(/^https?:\/\//, '') : null;
}

/**
 * Block-number explorer deep-link. Every other chain (7 of 9 fresh chains,
 * measured) gets `href: null` — plain text, no per-row dead icon, no "N/A"
 * badge (lib/explorer-links.ts' rule that a broken URL is worse than no
 * link at all).
 */
export function blockExplorerLink(chainId: number, blockNumber: number): BlockLink {
  const base = explorerBaseUrl(chainId);
  if (!base) return { href: null, ariaLabel: null };
  const host = explorerHost(chainId);
  return {
    href: `${base}/block/${blockNumber}`,
    ariaLabel: `Block ${blockNumber.toLocaleString('en-US')} on ${host} (opens in new tab)`,
  };
}

// -----------------------------------------------------------------------
// Shared absent/stalled copy — one definition so components/stats/
// RecentBlocks.tsx (chain mode) and components/stats/ChainBoard.tsx (#936
// step 2's row expansion) render byte-identical wording rather than two
// copies drifting apart. "No recent blocks" is a common state here (several
// chains are stalled for days), not an edge case, and must never look like
// a loading failure.
// -----------------------------------------------------------------------

export const staleChainModeText = (name: string) =>
  `No fresh blocks observed on ${name} in the last hour — its nodes are still reporting, but the chain may be halted or its reporters stale. Nothing is shown rather than replaying old blocks.`;

export const WAITING_FOR_BLOCKS_TEXT = 'No blocks yet — waiting for the next broadcast…';
