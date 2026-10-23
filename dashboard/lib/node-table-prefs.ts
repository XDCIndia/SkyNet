/**
 * Per-viewer stats node-table preferences (#1148): pinned rows, sort and
 * hidden columns. Pure parse/sort helpers — storage lives in
 * components/stats/useNodeTablePrefs.ts.
 */

export const NODE_TABLE_PREFS_KEY = 'skynet.stats.nodeTablePrefs.v1';

export const SORT_KEYS = ['block', 'name', 'peers', 'txpool', 'latency', 'client', 'seen'] as const;
export type NodeSortKey = (typeof SORT_KEYS)[number];
export type NodeSortDir = 'asc' | 'desc';

/** Columns a viewer may hide. rownum/pin/expand/node always stay. */
export const HIDEABLE_COLUMNS = [
  'role',
  'source',
  'coinbase',
  'client',
  'block',
  'committed',
  'peers',
  'txpool',
  'latency',
  'uptime',
  'sealed',
  'sync',
  'flags',
] as const;

export interface NodeTablePrefs {
  pinned: string[];
  sortKey: NodeSortKey;
  sortDir: NodeSortDir;
  hiddenColumns: string[];
}

export const DEFAULT_NODE_TABLE_PREFS: NodeTablePrefs = {
  pinned: [],
  sortKey: 'block',
  sortDir: 'desc',
  hiddenColumns: [],
};

/** Parse stored JSON; unknown / malformed values fall back to defaults. */
export function parseNodeTablePrefs(raw: string | null | undefined): NodeTablePrefs {
  if (!raw) return { ...DEFAULT_NODE_TABLE_PREFS };
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return { ...DEFAULT_NODE_TABLE_PREFS };
  }
  if (!v || typeof v !== 'object') return { ...DEFAULT_NODE_TABLE_PREFS };
  const o = v as Record<string, unknown>;
  const strs = (x: unknown): string[] =>
    Array.isArray(x) ? [...new Set(x.filter((s): s is string => typeof s === 'string'))] : [];
  return {
    pinned: strs(o.pinned),
    sortKey: (SORT_KEYS as readonly unknown[]).includes(o.sortKey)
      ? (o.sortKey as NodeSortKey)
      : DEFAULT_NODE_TABLE_PREFS.sortKey,
    sortDir: o.sortDir === 'asc' || o.sortDir === 'desc' ? o.sortDir : DEFAULT_NODE_TABLE_PREFS.sortDir,
    hiddenColumns: strs(o.hiddenColumns).filter((c) => (HIDEABLE_COLUMNS as readonly string[]).includes(c)),
  };
}

interface Sortable {
  name: string;
  blockNumber: number | null;
  peers: number | null;
  pending?: number | null;
  latencyMs: number | null;
  clientVersion?: string | null;
  clientType?: string | null;
  lastSeen?: string | null;
}

function sortValue(n: Sortable, key: NodeSortKey): number | string | null {
  switch (key) {
    case 'block':
      return n.blockNumber;
    case 'name':
      return n.name.toLowerCase();
    case 'peers':
      return n.peers;
    case 'txpool':
      return n.pending ?? null;
    case 'latency':
      return n.latencyMs;
    case 'client':
      return (n.clientVersion ?? n.clientType ?? '').toLowerCase() || null;
    case 'seen': {
      const t = n.lastSeen ? Date.parse(n.lastSeen) : NaN;
      return Number.isFinite(t) ? t : null;
    }
  }
}

/**
 * Pinned rows first, then by `rankOf` (#1213: masternodes before full nodes —
 * lower rank first, omitted = no grouping), then by the chosen key; nulls
 * always last regardless of direction. Pinned ids absent from `nodes` are
 * simply ignored (never removed from storage). Stable for equal keys.
 */
export function sortWithPins<T extends Sortable>(
  nodes: readonly T[],
  pinned: ReadonlySet<string>,
  keyOf: (n: T) => string,
  sortKey: NodeSortKey,
  sortDir: NodeSortDir,
  rankOf?: (n: T) => number
): T[] {
  const dir = sortDir === 'asc' ? 1 : -1;
  return [...nodes].sort((a, b) => {
    const pa = pinned.has(keyOf(a));
    const pb = pinned.has(keyOf(b));
    if (pa !== pb) return pa ? -1 : 1;
    if (rankOf) {
      const ra = rankOf(a);
      const rb = rankOf(b);
      if (ra !== rb) return ra - rb;
    }
    const va = sortValue(a, sortKey);
    const vb = sortValue(b, sortKey);
    if (va == null && vb == null) return 0;
    if (va == null) return 1;
    if (vb == null) return -1;
    if (va < vb) return -dir;
    if (va > vb) return dir;
    return 0;
  });
}
