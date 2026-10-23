/**
 * Node de-duplication for the /stats table.
 *
 * skynet.v_stats_nodes is keyed by (chain_id, name), and ethstats names
 * change whenever a node is renamed or moved to another host. The same
 * physical validator therefore shows up more than once — measured on chain
 * 2040: coinbase 0xfe49… as offline `xdc01-net2040-modern-929a783b-M6` AND
 * online `xdc02-net2040-modern-fe49`; 0x3599… as offline
 * `xdc01-net2040-modern-3599` AND online `xdc03-net2040-modern-3599`.
 *
 * Rule (per chain, per non-zero coinbase, case-insensitive):
 *   1. An ONLINE entry (`active`) is never folded away — two live nodes that
 *      share an etherbase (e.g. `sync-full` + `sync-archive` on 2040) are two
 *      real nodes and both stay.
 *   2. OFFLINE entries whose coinbase has at least one online entry are
 *      folded into the freshest online entry (latest lastSeen, then highest
 *      block, then name).
 *   3. When every entry for a coinbase is offline, the freshest one is kept
 *      and the rest are folded into it.
 *   4. Nodes with no coinbase or the zero address are never merged — the
 *      only identity they have is their name.
 * Folded names are preserved on the survivor as `aliases` ("also seen as").
 */

import { isZeroAddress } from './xdpos-panel';

export interface DedupableNode {
  name: string;
  chainId: number | null;
  coinbase: string | null;
  active: boolean;
  blockNumber: number | null;
  lastSeen?: string | null;
  aliases?: string[];
}

function seenMs(n: DedupableNode): number {
  const t = n.lastSeen ? Date.parse(n.lastSeen) : NaN;
  return Number.isFinite(t) ? t : -Infinity;
}

/** Freshest first: lastSeen desc, blockNumber desc, name asc. */
export function freshnessOrder(a: DedupableNode, b: DedupableNode): number {
  const sa = seenMs(a);
  const sb = seenMs(b);
  if (sa !== sb) return sb > sa ? 1 : -1;
  const bd = (b.blockNumber ?? -1) - (a.blockNumber ?? -1);
  if (bd !== 0) return bd;
  return a.name.localeCompare(b.name);
}

export function dedupeNodes<T extends DedupableNode>(nodes: readonly T[]): T[] {
  const groups = new Map<string, T[]>();
  const out: T[] = [];
  const order: string[] = [];
  for (const n of nodes) {
    if (!n.coinbase || isZeroAddress(n.coinbase)) {
      out.push(n);
      continue;
    }
    const key = `${n.chainId ?? ''}|${n.coinbase.toLowerCase()}`;
    const g = groups.get(key);
    if (g) g.push(n);
    else {
      groups.set(key, [n]);
      order.push(key);
    }
  }
  for (const key of order) {
    const g = groups.get(key)!;
    const online = g.filter((n) => n.active).sort(freshnessOrder);
    const offline = g.filter((n) => !n.active).sort(freshnessOrder);
    if (online.length > 0) {
      const [survivor, ...rest] = online;
      out.push(withAliases(survivor!, offline));
      out.push(...rest);
    } else {
      const [survivor, ...rest] = offline;
      out.push(withAliases(survivor!, rest));
    }
  }
  return out;
}

function withAliases<T extends DedupableNode>(survivor: T, folded: T[]): T {
  if (folded.length === 0) return survivor;
  const aliases = [...new Set([...(survivor.aliases ?? []), ...folded.map((n) => n.name)])];
  return { ...survivor, aliases };
}
