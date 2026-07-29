/**
 * XDC SkyNet — Node source classification (peer vs agent-managed)
 *
 * Refs #852, #837, #814.
 *
 * The fleet visible on /stats, /nodes and /dashboard/multi-client is NOT one
 * population. It is two, and they can never report the same telemetry:
 *
 *  - agent-managed  — onboarded via /api/v1/nodes/register (or an operator
 *    manually inserting an skynet.api_keys row). Runs the SkyNet agent
 *    (agent/main.go / skynet-agent.sh), which posts host metrics — disk,
 *    CPU, memory, IOPS, peer detail — to /api/v1/nodes/heartbeat.
 *  - ethstats-discovered peer — a network participant seen over the
 *    ethstats websocket protocol. lib/ethstats-ingest.ts writes its
 *    skynet.nodes row from `hello`/`block`/`stats` frames. That module
 *    contains ZERO disk fields (grep it — the wire protocol has none), so
 *    disk/IOPS/host-resource metrics and "peer detail" are not merely
 *    missing for these nodes, they are STRUCTURALLY IMPOSSIBLE: no agent
 *    process exists on the host to collect or send them.
 *
 * The finding this module encodes (verified against the live DB, see the
 * PR description for the exact numbers measured): a node is agent-managed
 * if and only if `skynet.api_keys` holds a row whose `node_id` references
 * it. That is the credential the agent authenticates heartbeats with — it
 * cannot exist without someone having provisioned the node (register route
 * or an operator inserting a key by hand). Every other node's row was
 * created (or is only ever updated) by the ethstats ingest path.
 *
 * A cleaner-looking alternative was considered and rejected: `lib/
 * client-adoption.ts`'s `buildSnapshotRows` already guesses source from
 * whether `name` parses as a UUID (on the theory that the legacy
 * auto-create branch of the heartbeat route sets `name = nodeId`). Checked
 * against the live fleet: none of the 3 nodes that actually hold an
 * api_keys row have a UUID name — all 3 were provisioned through
 * /api/v1/nodes/register, which always stores the human-chosen name. That
 * heuristic is not wrong so much as it is describing a code path nothing
 * in the current fleet takes; it was not reused here. `host <> ''` was also
 * considered and rejected: 3 rows in the live table are seeded demo/test
 * data (RFC 5737 documentation IPs) with a real `host` and no api_keys row
 * at all, which would have misclassified them as agent-managed.
 *
 * This module is pure/DB-free except for `fetchManagedNodeKeys`, which
 * issues exactly one bounded query (api_keys is a handful of rows; see the
 * PR description for the EXPLAIN plan) and returns a plain Set for callers
 * to join against in application code — no per-node subquery, no join
 * against node_metrics (5.4M+ rows).
 */

// =============================================================================
// Classification
// =============================================================================

export type NodeSource = 'managed' | 'peer';

/**
 * A node is 'managed' iff it has (or ever had) an skynet.api_keys row — the
 * credential the SkyNet agent authenticates with. Everything else is a
 * 'peer': discovered via ethstats, never provisioned, no agent to ask.
 */
export function deriveNodeSource(hasApiKey: boolean): NodeSource {
  return hasApiKey ? 'managed' : 'peer';
}

export interface NodeSourceInfo {
  source: NodeSource;
  /** Short label for a table cell / badge. */
  label: string;
  /** Longer explanation for a tooltip / legend. */
  description: string;
}

const MANAGED_INFO: NodeSourceInfo = {
  source: 'managed',
  label: 'Managed',
  description: 'Agent-managed — provisioned with a SkyNet API key and reporting host metrics via the agent.',
};

const PEER_INFO: NodeSourceInfo = {
  source: 'peer',
  label: 'Peer',
  description: 'Ethstats-discovered peer — a network participant seen over the ethstats protocol, not a SkyNet-managed node. Host-level metrics are not applicable.',
};

export function nodeSourceInfo(source: NodeSource): NodeSourceInfo {
  return source === 'managed' ? MANAGED_INFO : PEER_INFO;
}

/** Convenience: classify straight from the boolean and describe it in one call. */
export function describeNodeSource(hasApiKey: boolean): NodeSourceInfo {
  return nodeSourceInfo(deriveNodeSource(hasApiKey));
}

// =============================================================================
// Agent-only metric presentation — "not applicable" vs "no data" vs a value
// =============================================================================

/**
 * Three distinct states a UI must be able to tell apart (this is the whole
 * point of the change — collapsing any two of these back together recreates
 * the ambiguity that misdiagnosed #852):
 *
 *  - 'value'          the node reported this metric; show it.
 *  - 'not_applicable'  the node is a peer — it structurally cannot report
 *                      this metric (no agent). This is NEVER a problem.
 *  - 'no_data'         the node is agent-managed but hasn't reported this
 *                      metric (yet, or it's stalled/silent). This MAY be a
 *                      problem — same "unknown, not false-green" principle
 *                      as #850's status handling and #426's
 *                      insufficient_data ETA verdict.
 */
export type MetricAvailability = 'value' | 'not_applicable' | 'no_data';

export interface MetricPresentation {
  availability: MetricAvailability;
  /** What to render in the cell. */
  display: string;
  /** What to put in a `title=`/tooltip attribute; '' when there's nothing to add. */
  tooltip: string;
}

/** Rendered for both not_applicable and no_data — a value is never faked as 0/blank. */
export const METRIC_PLACEHOLDER = '—'; // em dash

export const NOT_APPLICABLE_TOOLTIP =
  'Not applicable — this is an ethstats-discovered peer with no SkyNet agent, so it cannot report this metric.';

export const NO_DATA_TOOLTIP = 'No data reported yet.';

/**
 * Present an agent-only metric (disk, IOPS, CPU/memory-when-agent-sourced,
 * peer detail, …) for a node of a known source.
 *
 * `value` should be the raw metric (already unit-formatted by the caller via
 * `format`, or a pre-formatted string/number to pass straight through when
 * `format` is omitted). `null`/`undefined` means "no row" — the caller must
 * not pre-convert missing data to 0 or '' before calling this; that
 * distinction (missing vs. genuinely zero) is exactly what this function
 * exists to preserve for managed nodes.
 */
export function presentAgentOnlyMetric<T>(
  source: NodeSource,
  value: T | null | undefined,
  format: (value: T) => string
): MetricPresentation {
  if (source === 'peer') {
    return { availability: 'not_applicable', display: METRIC_PLACEHOLDER, tooltip: NOT_APPLICABLE_TOOLTIP };
  }
  if (value === null || value === undefined) {
    return { availability: 'no_data', display: METRIC_PLACEHOLDER, tooltip: NO_DATA_TOOLTIP };
  }
  return { availability: 'value', display: format(value), tooltip: '' };
}

// =============================================================================
// Aggregate counts — never silently mix the two populations
// =============================================================================

export interface NodeSourceCounts {
  total: number;
  managed: number;
  peers: number;
}

export interface NodeSourceCountable {
  hasApiKey: boolean;
}

/** Tally a list of nodes (already classified) into total/managed/peers. */
export function countNodesBySource(nodes: readonly NodeSourceCountable[]): NodeSourceCounts {
  let managed = 0;
  for (const n of nodes) {
    if (n.hasApiKey) managed += 1;
  }
  return { total: nodes.length, managed, peers: nodes.length - managed };
}

/**
 * One-line summary for anywhere a page currently prints a bare node count
 * ("45 nodes"). Always names both populations so a reader can never mistake
 * "45" for 45 comparable, fully-instrumented nodes.
 */
export function formatNodeCountSummary(counts: NodeSourceCounts): string {
  return `${counts.total} nodes (${counts.managed} managed / ${counts.peers} peers)`;
}

// =============================================================================
// DB lookup — bounded, single query, no join against node_metrics
// =============================================================================

/**
 * Structurally identical to lib/stats-payload.ts's StatsQueryFn and
 * lib/db's queryWithResilience (both `(text) => Promise<{ rows: unknown[] }>`)
 * so any of those can be passed straight through without an adapter.
 */
export type NodeSourceQueryFn = (text: string) => Promise<{ rows: unknown[] }>;

/**
 * Query text is exported so it can be verified/EXPLAINed independently of
 * the fetch wrapper below (see __tests__ and the PR description).
 *
 * skynet.api_keys holds a handful of rows fleet-wide (3 in production as of
 * this writing) — this is a nested-loop over a seq scan of api_keys joined
 * to skynet.nodes by primary key, not a scan of node_metrics. Bounded by
 * construction: it can never return more rows than api_keys has.
 */
export const MANAGED_NODE_KEYS_SQL = `
  SELECT DISTINCT n.name, n.chain_id
  FROM skynet.nodes n
  JOIN skynet.api_keys ak ON ak.node_id = n.id
`;

/** Stable join key for a (name, chainId) pair — nodes identity post-migration 035. */
export function nodeSourceKey(name: string, chainId: number | string | null | undefined): string {
  return `${name}|${chainId ?? ''}`;
}

/**
 * Fetch the set of (name, chainId) keys that belong to agent-managed nodes.
 * Callers join their own node rows against this set via `nodeSourceKey` —
 * kept as a plain Set (not a DB join into whatever page-specific node query
 * is already running) so this never adds a join condition to a query that
 * touches node_metrics.
 */
export async function fetchManagedNodeKeys(query: NodeSourceQueryFn): Promise<Set<string>> {
  const { rows } = await query(MANAGED_NODE_KEYS_SQL);
  const keys = new Set<string>();
  for (const row of rows) {
    const r = row as { name?: unknown; chain_id?: unknown };
    keys.add(nodeSourceKey(String(r.name ?? ''), (r.chain_id as number | string | null) ?? null));
  }
  return keys;
}
