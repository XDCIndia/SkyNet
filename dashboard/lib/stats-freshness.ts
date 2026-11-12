import type { StatsNode } from '@/lib/hooks/useWebSocket';

/**
 * RT-UI-2: live freshness helpers for the /stats table and header.
 *
 * The WS `nodes` channel rebroadcasts the full fleet every push, so the UI
 * can't tell from object identity which rows actually moved. These helpers
 * diff consecutive payloads and format the real last-push latency.
 */

/**
 * Stable, UNIQUE identity for a table row (used as the React key in
 * StatsNodeTable and as the diff key below).
 *
 * #848: this was `${name}|${ip ?? ''}`, which is not unique on /stats. That
 * page serves the ANONYMOUS payload, where IPs are masked — measured live, 156
 * entries carried only 13 distinct `ip` values and most were null. So the key
 * collapsed to the node name, and names collide: the same operator runs the
 * same-named node on several chains, giving 156 entries but only 130 distinct
 * keys — 26 duplicates, one name appearing 3x.
 *
 * Duplicate React keys break reconciliation: React cannot tell which row is
 * which across a re-render, so stale rows are left in the DOM and the tbody
 * grows on every WS push while the footer (computed from the array length, not
 * the DOM) keeps reporting the correct total. That is exactly the reported
 * symptom — rows climbing past 300 with only ~24 unique names visible.
 *
 * chainId disambiguates completely: verified against the live payload, 156/156
 * keys unique. It is also stable for the life of a node, so the flash/diff
 * semantics below are unaffected — a node never migrates between chains, and if
 * it did, that is a genuinely different row.
 *
 * Note the payload carries no node id; `name`+`chainId` is the only identity
 * available client-side. If a stable id is ever added to the anon frame, prefer
 * it outright.
 */
export function nodeRowKey(node: StatsNode): string {
  return `${node.name}|${node.ip ?? ''}|${node.chainId ?? ''}`;
}

/**
 * Returns the row keys whose operator-relevant STATE changed between two
 * consecutive nodes payloads: online/offline, syncing flip, or peers dropping
 * to / recovering from zero. Routine telemetry (block advancing every ~2 s,
 * txpool churn, peer count wobble) is deliberately not a change: flashing it
 * lit up every row on every broadcast, so nothing stood out and the table
 * read as constant flicker.
 *
 * A node that appears for the first time (not present in `prev`) counts as
 * changed so its new row flashes in. The very first payload after mount has
 * no `prev`, so nothing flashes on initial render.
 */
const peerless = (p: number | null): boolean => p == null || p === 0;

export function diffChangedNodeKeys(
  prev: StatsNode[] | null | undefined,
  next: StatsNode[] | null | undefined
): Set<string> {
  const changed = new Set<string>();
  if (!prev || !next) return changed;
  const prevByKey = new Map(prev.map(n => [nodeRowKey(n), n]));
  for (const node of next) {
    const key = nodeRowKey(node);
    const before = prevByKey.get(key);
    if (
      !before ||
      before.active !== node.active ||
      before.syncing !== node.syncing ||
      peerless(before.peers) !== peerless(node.peers)
    ) {
      changed.add(key);
    }
  }
  return changed;
}

/** '0.8s ago' under a minute, then '1m 05s ago' — for the LIVE header chip. */
export function formatAgo(ms: number): string {
  const totalSeconds = Math.max(0, ms) / 1000;
  if (totalSeconds < 60) return `${totalSeconds.toFixed(1)}s ago`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = Math.round(totalSeconds % 60);
  return `${minutes}m ${String(seconds).padStart(2, '0')}s ago`;
}
