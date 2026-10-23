'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  DEFAULT_NODE_TABLE_PREFS,
  NODE_TABLE_PREFS_KEY,
  parseNodeTablePrefs,
  type NodeSortKey,
  type NodeTablePrefs,
} from '@/lib/node-table-prefs';

function read(): NodeTablePrefs {
  try {
    return parseNodeTablePrefs(window.localStorage.getItem(NODE_TABLE_PREFS_KEY));
  } catch {
    return { ...DEFAULT_NODE_TABLE_PREFS };
  }
}

/**
 * Per-viewer node-table prefs in localStorage (#1148). Renders defaults on
 * the server / first paint, then hydrates; every storage access is guarded
 * so a blocked or full store just means non-persistent prefs.
 */
export function useNodeTablePrefs() {
  const [prefs, setPrefs] = useState<NodeTablePrefs>(DEFAULT_NODE_TABLE_PREFS);

  useEffect(() => {
    setPrefs(read());
  }, []);

  const update = useCallback((fn: (p: NodeTablePrefs) => NodeTablePrefs) => {
    setPrefs((prev) => {
      const next = fn(prev);
      try {
        window.localStorage.setItem(NODE_TABLE_PREFS_KEY, JSON.stringify(next));
      } catch {
        // storage unavailable — keep in-memory only
      }
      return next;
    });
  }, []);

  const togglePin = useCallback(
    (id: string) =>
      update((p) => ({
        ...p,
        pinned: p.pinned.includes(id) ? p.pinned.filter((x) => x !== id) : [...p.pinned, id],
      })),
    [update]
  );
  const toggleColumn = useCallback(
    (col: string) =>
      update((p) => ({
        ...p,
        hiddenColumns: p.hiddenColumns.includes(col)
          ? p.hiddenColumns.filter((c) => c !== col)
          : [...p.hiddenColumns, col],
      })),
    [update]
  );
  const setSort = useCallback(
    (key: NodeSortKey) =>
      update((p) => ({
        ...p,
        sortKey: key,
        sortDir: p.sortKey === key ? (p.sortDir === 'asc' ? 'desc' : 'asc') : key === 'name' || key === 'client' ? 'asc' : 'desc',
      })),
    [update]
  );

  return { prefs, togglePin, toggleColumn, setSort };
}
