/**
 * Search + quick-filter helpers for the /stats node table. Pure (no DOM) so
 * vitest's node environment can test them directly.
 */

import type { StatsNode } from './hooks/useWebSocket';
import type { NodeTableRole } from './stats-operator';
import { syncFlagsOf, syncInfoLabel } from './stats-row';

/** Quick-filter chips. `sync:<mode>` chips are generated from the data. */
export type NodeQuickFilter = 'validators' | 'followers' | 'syncing' | 'offline' | `sync:${string}`;

export const VALIDATOR_ROLES: ReadonlySet<NodeTableRole> = new Set(['seated', 'standby', 'producer']);

/** Distinct sync modes present, sorted, for the `sync:<mode>` chips. */
export function syncModesOf(nodes: ReadonlyArray<Pick<StatsNode, 'name' | 'syncMode'>>): string[] {
  return [...new Set(nodes.map((n) => syncFlagsOf(n).syncMode).filter((m): m is string => !!m))].sort();
}

/** Case-insensitive substring match over name, aliases, coinbase, client and sync label. */
export function matchesQuery(node: StatsNode, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const hay = [
    node.name,
    ...(node.aliases ?? []),
    node.coinbase,
    node.clientType,
    node.clientVersion,
    syncInfoLabel(syncFlagsOf(node)),
    node.ip,
  ];
  return hay.some((s) => s != null && s.toLowerCase().includes(q));
}

export function matchesQuickFilters(
  node: StatsNode,
  filters: ReadonlySet<NodeQuickFilter>,
  role: NodeTableRole
): boolean {
  for (const f of filters) {
    if (f === 'validators' && !VALIDATOR_ROLES.has(role)) return false;
    if (f === 'followers' && VALIDATOR_ROLES.has(role)) return false;
    if (f === 'syncing' && !(node.active && node.syncing)) return false;
    if (f === 'offline' && node.active) return false;
    if (f.startsWith('sync:') && (syncFlagsOf(node).syncMode ?? '') !== f.slice(5)) return false;
  }
  return true;
}

export function filterNodeRows<T extends StatsNode>(
  nodes: readonly T[],
  query: string,
  filters: ReadonlySet<NodeQuickFilter>,
  roleOf: (n: T) => NodeTableRole
): T[] {
  if (!query.trim() && filters.size === 0) return [...nodes];
  return nodes.filter((n) => matchesQuery(n, query) && matchesQuickFilters(n, filters, roleOf(n)));
}
