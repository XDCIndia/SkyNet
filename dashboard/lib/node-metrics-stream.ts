/**
 * lib/node-metrics-stream.ts — the two streams sharing skynet.node_metrics
 * (Issue #886).
 *
 * skynet.node_metrics is written by two structurally different producers:
 *
 *   chain event    lib/ethstats-ingest.ts — one row per block/stats event
 *                  the ethstats protocol receives from a connected peer.
 *                  ~4.7M rows/day fleet-wide (verified 2026-07-30: 197,661
 *                  rows in one hour across 422 distinct node_ids). Never
 *                  carries disk_percent/cpu_percent/memory_percent — the
 *                  ethstats wire protocol has no such fields, so
 *                  upsertEthstatsNode()'s INSERT never sets them.
 *
 *   host telemetry lib/collector.ts (SkyNet's own RPC/Prometheus poller) and
 *                  both heartbeat routes (app/api/v1/nodes/heartbeat,
 *                  app/api/v1/nodes/[id]/heartbeat) and
 *                  app/api/v1/nodes/metrics/route.ts — a few hundred
 *                  rows/hour (461 in the hour measured for #886) across a
 *                  handful of agent-managed nodes (6 distinct node_ids
 *                  historically as of 2026-07-30). These are the only
 *                  writers that ever populate disk_percent/cpu_percent/
 *                  memory_percent.
 *
 * Verified against production on 2026-07-30: the node_id sets of the two
 * streams are currently DISJOINT (zero overlap, all-time). That is an
 * accident of which nodes happen to be ethstats peers vs. agent-managed —
 * nothing in the schema or the writers enforces it, and the OTLP/Prometheus
 * remote-write ingestion path (lib/ingest/persist.ts, #634) explicitly binds
 * an arbitrary API-keyed node_id, so a node that is also an ethstats peer
 * could start writing both streams without any code change here. Read paths
 * that want ONLY host telemetry must filter explicitly rather than relying
 * on "the latest row for this node" — that assumption is only true today by
 * coincidence of fleet topology.
 *
 * This module is the discriminator used by both the SQL predicate below and
 * any future `source` column: it is DERIVED from existing columns (no
 * migration required) rather than inferred from a new one, which is exactly
 * the non-destructive first step #886 asks for. See docs/886-node-metrics-
 * stream-split.md for the full design writeup and the follow-up migration
 * proposal (a literal `source` column + partial indexes) that this derived
 * predicate is a stepping stone toward.
 */

/**
 * SQL predicate (safe to inline — no user input, no bind params) matching
 * rows written by a host-telemetry producer: collector.ts or either
 * heartbeat route. True whenever at least one of the three OS-resource
 * columns is populated; ethstats never sets any of them.
 *
 * Use this — not `disk_percent IS NOT NULL` alone — because a host sample
 * missing disk data (a transient collector error) but carrying cpu/memory
 * should still count as "the host-telemetry stream," not get bucketed with
 * chain events.
 */
export const HOST_TELEMETRY_SQL = `(disk_percent IS NOT NULL OR cpu_percent IS NOT NULL OR memory_percent IS NOT NULL)`;

/**
 * SQL predicate matching rows written by the ethstats per-block chain-event
 * path. Exact negation of HOST_TELEMETRY_SQL — kept as a separate export
 * (rather than making call sites write `NOT (...)`) so both predicates read
 * the same in `\d node_metrics` output, EXPLAIN plans, and future partial
 * indexes (see the phase-1 migration, which builds one index per predicate).
 */
export const CHAIN_EVENT_SQL = `(disk_percent IS NULL AND cpu_percent IS NULL AND memory_percent IS NULL)`;

/** JS-side equivalent of HOST_TELEMETRY_SQL, for rows already fetched (e.g. a
 * generic `SELECT *` lateral join) where adding a second query is not worth
 * it. Keep both forms in sync — this is intentionally not the "prettier"
 * `Boolean(a ?? b ?? c)` because that would also treat `0` as present, which
 * IS a meaningful reading (0% used) and must count as present. */
export function isHostTelemetryRow(row: {
  disk_percent?: unknown;
  cpu_percent?: unknown;
  memory_percent?: unknown;
}): boolean {
  return row.disk_percent != null || row.cpu_percent != null || row.memory_percent != null;
}
