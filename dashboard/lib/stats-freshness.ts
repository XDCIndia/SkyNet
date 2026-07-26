import type { StatsNode } from '@/lib/hooks/useWebSocket';

/**
 * RT-UI-2: live freshness helpers for the /stats table and header.
 *
 * The WS `nodes` channel rebroadcasts the full fleet every push, so the UI
 * can't tell from object identity which rows actually moved. These helpers
 * diff consecutive payloads and format the real last-push latency.
 */

/** Stable identity for a table row (mirrors the row key in StatsNodeTable). */
export function nodeRowKey(node: StatsNode): string {
  return `${node.name}|${node.ip ?? ''}`;
}

/**
 * Returns the row keys whose operator-relevant telemetry changed between two
 * consecutive nodes payloads. Compared fields: name (identity), blockNumber,
 * peers, pending. Latency/propagation cells live inside the same row, so they
 * are highlighted by the row flash whenever any of these change.
 *
 * A node that appears for the first time (not present in `prev`) counts as
 * changed so its new row flashes in. The very first payload after mount has
 * no `prev`, so nothing flashes on initial render.
 */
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
      before.blockNumber !== node.blockNumber ||
      before.peers !== node.peers ||
      before.pending !== node.pending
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
