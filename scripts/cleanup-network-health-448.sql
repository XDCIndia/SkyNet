-- =============================================================================
-- One-off cleanup for #448: skynet.network_health rows inflated by N² cross join
-- =============================================================================
-- Bug: calculateNetworkHealth() aggregated `FROM latest_metrics CROSS JOIN
-- node_health` (one row per node each), producing N² rows. Every snapshot
-- written while the bug was live stored:
--   total_nodes                        = N²   (should be N)
--   healthy/degraded/offline_nodes     = N × true count
--   total_peers                        = N × true sum
-- Averages (avg_block_height, avg_sync_percent, avg_rpc_latency_ms),
-- max_block_height and health_score are ratios over the same cross join and
-- are NOT inflated — but they are recomputed here anyway so every fixed row
-- is fully consistent.
--
-- The query fix landed in dashboard/lib/collector.ts (commit 77f7ac9); this
-- script repairs the historical rows already persisted.
--
-- Usage:
--   psql "$DATABASE_URL" -f scripts/cleanup-network-health-448.sql
--
-- Idempotent: re-running only touches rows still inconsistent with the
-- underlying skynet.node_metrics data. Safe to run repeatedly.
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- 1) Diagnostic: list snapshots whose stored counts disagree with the number
--    of distinct nodes that actually reported metrics in the 5-minute
--    collection window ending at collected_at. (Read-only; review before the
--    UPDATE below commits.)
-- -----------------------------------------------------------------------------
SELECT
  h.id,
  h.collected_at,
  h.total_nodes   AS stored_total_nodes,
  r.total_nodes   AS actual_total_nodes,
  h.total_peers   AS stored_total_peers,
  r.total_peers   AS actual_total_peers
FROM skynet.network_health h
JOIN LATERAL (
  SELECT
    COUNT(*)                    AS total_nodes,
    COALESCE(SUM(m.peer_count), 0) AS total_peers
  FROM (
    SELECT DISTINCT ON (nm.node_id)
      nm.node_id, nm.peer_count
    FROM skynet.node_metrics nm
    WHERE nm.collected_at >  h.collected_at - INTERVAL '5 minutes'
      AND nm.collected_at <= h.collected_at
    ORDER BY nm.node_id, nm.collected_at DESC
  ) m
) r ON TRUE
WHERE h.total_nodes <> r.total_nodes
   OR h.total_peers <> r.total_peers
ORDER BY h.collected_at;

-- -----------------------------------------------------------------------------
-- 2) Repair: recompute every inconsistent snapshot from skynet.node_metrics.
--    The health classification mirrors collector.ts exactly:
--      healthy  : sync_percent >= 99 AND peer_count >= 3 AND rpc_latency < 1000
--      offline  : peer_count = 0 OR rpc_latency_ms > 5000
--      degraded : everything else (including NULL metrics, matching the
--                 original CASE fall-through)
-- -----------------------------------------------------------------------------
UPDATE skynet.network_health h
SET
  total_nodes        = r.total_nodes,
  healthy_nodes      = r.healthy_nodes,
  degraded_nodes     = r.total_nodes - r.healthy_nodes - r.offline_nodes,
  offline_nodes      = r.offline_nodes,
  total_peers        = r.total_peers,
  avg_block_height   = r.avg_block_height,
  max_block_height   = r.max_block_height,
  avg_sync_percent   = r.avg_sync_percent,
  avg_rpc_latency_ms = r.avg_rpc_latency_ms,
  health_score       = CASE
                         WHEN r.total_nodes > 0
                         THEN ROUND(100.0 * r.healthy_nodes / r.total_nodes)::int
                         ELSE 0
                       END
FROM (
  SELECT
    h2.id,
    COUNT(*) AS total_nodes,
    COUNT(*) FILTER (
      WHERE m.sync_percent >= 99 AND m.peer_count >= 3 AND m.rpc_latency_ms < 1000
    ) AS healthy_nodes,
    COUNT(*) FILTER (
      WHERE m.peer_count = 0 OR m.rpc_latency_ms > 5000
    ) AS offline_nodes,
    COALESCE(SUM(m.peer_count), 0)          AS total_peers,
    COALESCE(AVG(m.block_height), 0)::bigint  AS avg_block_height,
    COALESCE(MAX(m.block_height), 0)          AS max_block_height,
    COALESCE(AVG(m.sync_percent), 0)          AS avg_sync_percent,
    COALESCE(AVG(m.rpc_latency_ms), 0)::int   AS avg_rpc_latency_ms
  FROM skynet.network_health h2
  JOIN LATERAL (
    SELECT DISTINCT ON (nm.node_id)
      nm.node_id, nm.block_height, nm.sync_percent, nm.peer_count, nm.rpc_latency_ms
    FROM skynet.node_metrics nm
    WHERE nm.collected_at >  h2.collected_at - INTERVAL '5 minutes'
      AND nm.collected_at <= h2.collected_at
    ORDER BY nm.node_id, nm.collected_at DESC
  ) m ON TRUE
  GROUP BY h2.id
) r
WHERE r.id = h.id
  AND (
       h.total_nodes   <> r.total_nodes
    OR h.healthy_nodes <> r.healthy_nodes
    OR h.offline_nodes <> r.offline_nodes
    OR h.total_peers   <> r.total_peers
  );

-- -----------------------------------------------------------------------------
-- 3) Snapshots with NO node_metrics left in their window (e.g. raw metrics
--    already purged by data retention) cannot be recomputed and are skipped
--    by the JOIN above. If you prefer to drop unverifiable rows whose counts
--    are impossible (total_nodes exceeds the number of nodes that ever
--    existed), uncomment:
--
-- DELETE FROM skynet.network_health h
-- WHERE h.total_nodes > (SELECT COUNT(*) FROM skynet.nodes)
--   AND NOT EXISTS (
--     SELECT 1 FROM skynet.node_metrics nm
--     WHERE nm.collected_at >  h.collected_at - INTERVAL '5 minutes'
--       AND nm.collected_at <= h.collected_at
--   );
-- -----------------------------------------------------------------------------

COMMIT;
