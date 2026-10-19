/**
 * Query layer for skynet.node_metrics (#1097) — the seam for the #886 split.
 * Readers build their SQL from here so a schema change is one edit, not ~90.
 * Pure string builders: no DB import, so ws-server.ts can use them too.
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

const IDENT = /^[a-z_][a-z0-9_]*$/;

/**
 * Subquery: the newest node_metrics row per node inside a time window, one
 * LATERAL probe per node (rides idx_metrics_node_time). Output columns are
 * `node_id` plus `columns`. Equivalent to
 * `SELECT DISTINCT ON (node_id) ... WHERE collected_at > NOW() - window
 *  ORDER BY node_id, collected_at DESC`, except that rows with a NULL node_id
 * (column is nullable) are dropped — only use where the result is joined to
 * skynet.nodes anyway.
 *
 * `columns` and `windowMinutes` are interpolated, so both are validated.
 */
export function latestMetricsPerNodeSql(opts: { columns: string[]; windowMinutes: number }): string {
  const { columns, windowMinutes } = opts;
  if (!Number.isInteger(windowMinutes) || windowMinutes <= 0) throw new Error('windowMinutes must be a positive integer');
  if (!columns.length || !columns.every((c) => IDENT.test(c))) throw new Error('invalid column name');
  return `SELECT n.id AS node_id, ${columns.map((c) => `m.${c}`).join(', ')}
       FROM skynet.nodes n
       CROSS JOIN LATERAL (
         SELECT ${columns.join(', ')}
         FROM skynet.node_metrics
         WHERE node_id = n.id
           AND collected_at > NOW() - INTERVAL '${windowMinutes} minutes'
         ORDER BY collected_at DESC
         LIMIT 1
       ) m`;
}
