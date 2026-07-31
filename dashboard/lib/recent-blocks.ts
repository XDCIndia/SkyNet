/**
 * Pure helpers backing the #916 Recent Blocks revamp (refs #913): fleet mode
 * (the "all" selector no longer discards every chain but one), the Seen
 * (observation-lag) column, the Producer correlation chip, and explorer
 * deep-links. This project's vitest runs in 'node' (no jsdom) — same
 * precedent as lib/stats-row.ts / lib/stats-underperformance.ts: real logic
 * lives here as pure, directly-testable functions rather than inline in the
 * component.
 */

import { sortChainIdsByFavourite, getChainConfig } from './chains';
import { isZeroAddress } from './xdpos-panel';
import type { StatsRecentBlock } from './hooks/useWebSocket';

// -----------------------------------------------------------------------
// §4.1/§4.2/§5.2 — fleet-mode row set.
// -----------------------------------------------------------------------

/** The subset of StatsNetworkSummary this module needs — a structural type
 *  so it has no import-time dependency on lib/hooks/useWebSocket.ts beyond
 *  StatsRecentBlock. */
export interface FleetNetworkSummary {
  chainId: number;
  active: number;
}

/**
 * Union of every chain id that earns a fleet-mode row: chains with
 * currently-*reporting* nodes (`active > 0`), AND chains with a
 * recent-blocks window entry. Neither set alone is sufficient (design doc
 * §5.2): a chain whose nodes all dropped off must keep its row via block
 * data alone, and a chain with reporting nodes but no block data yet still
 * gets a (stale) row rather than silently vanishing.
 *
 * `active > 0`, not "has a `v_stats_network` row at all": that view groups
 * over every chain_id `v_stats_nodes` has EVER recorded a node for, with no
 * time bound (measured live: 49 distinct chain_ids, most with zero currently
 * active nodes — some inactive for as long as the fleet has existed).
 * Admitting every row would balloon fleet mode from the design's ~10-row
 * budget (§5.2 "N ≤ ~10 rows today") into a permanent wall of dead-chain
 * stale rows that will never recover. A chain with zero active nodes AND no
 * recent block data is not "reporting" by any definition this panel uses;
 * it simply doesn't get a row (same as it doesn't get a NetworkSelector
 * entry either — StatsPageContent's `chainIds` applies the same live-vs-ever
 * distinction for the selector).
 *
 * Sorted statically, favourites first, ascending id otherwise
 * (`sortChainIdsByFavourite`) — deliberately NOT re-sorted by height, age, or
 * freshness on every call, because a row that jumps position on every WS
 * push is exactly the layout-shift churn this design removes (§4.2).
 */
export function fleetChainIds(
  networks: readonly FleetNetworkSummary[],
  recentByChain: Record<string, StatsRecentBlock[]> | null | undefined
): number[] {
  const ids = new Set<number>();
  for (const n of networks) {
    if (n.active > 0) ids.add(n.chainId);
  }
  if (recentByChain) {
    for (const key of Object.keys(recentByChain)) {
      const id = Number(key);
      if (Number.isFinite(id)) ids.add(id);
    }
  }
  return sortChainIdsByFavourite(Array.from(ids));
}

// -----------------------------------------------------------------------
// §5.1/§6.5 — Seen (observation lag).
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
 *  Exported so callers needing the raw (unformatted, unclamped) lag — e.g. a
 *  future window-level aggregate — share this module's one definition of
 *  "raw lag" instead of re-deriving it. */
export function rawSeenLagSec(blockTs: string | null, firstSeenAt: string | null): number | null {
  if (blockTs == null || firstSeenAt == null) return null;
  const blockMs = new Date(blockTs).getTime();
  const seenMs = new Date(firstSeenAt).getTime();
  if (!Number.isFinite(blockMs) || !Number.isFinite(seenMs)) return null;
  return (seenMs - blockMs) / 1000;
}

/**
 * Observation lag for one block, formatted per §5.1/§6.5:
 *   - either timestamp null -> `—` with a title naming which side is absent
 *     (never collapsed into one generic reason — the two causes are
 *     distinguishable and the copy says which one it is).
 *   - ANY negative lag -> `skew` (#936 step 3: two chains measured live,
 *     27193 at −0.69s average and 24681 at −0.64s average over hundreds of
 *     blocks, slipped through the previous `< −1s` guard and would have
 *     rendered as a plausible-looking near-zero/negative propagation number.
 *     `first_seen_at` preceding `block_ts` is physically impossible — we
 *     cannot observe a block before it was produced — so it is always node
 *     clock skew, never a measurement, however small the magnitude).
 *   - `>= 0` -> one decimal under 10s (`+0.2s`), whole seconds at/above it.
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
  const text = lagSec < 10 ? `+${lagSec.toFixed(1)}s` : `+${Math.round(lagSec)}s`;
  return { text, title: `Observed ${text} after the block's own reported timestamp.` };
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
// §5.1 header toggle — Age <-> UTC.
// -----------------------------------------------------------------------

/** `HH:MM:SS` in UTC — log-correlation format for the Age/UTC header toggle. */
export function formatUtcClock(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}
