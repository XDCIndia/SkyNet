-- Migration 038 (up): freshness-gate v_stats_nodes.propagation_ms (#608).
--
-- propagation_ms is computed from the node's LATEST-EVER node_metrics row
-- joined to stats_blocks (7-day retention, 036) with no last_seen condition —
-- so a node that died up to 7 days ago still contributes to:
--   - v_stats_network.avg_propagation_ms (its FILTER only bounds 0..60000ms),
--   - the WS propagation histogram (ws-server.ts buckets every row with
--     non-null propagation_ms),
--   - the per-node table cell (a days-dead node shows a plain "0.4s").
-- Every sibling stat on the same page (is_active, active_count, best_block)
-- uses the 5-minute liveness window; propagation now does too. Gating the
-- CASE makes the value NULL for stale nodes, which excludes them from the
-- AVG, the histogram, and the table cell in one change.
--
-- Baseline differential (arsenal §A): this body is the LIVE 037 definition
-- (verified against pg_get_viewdef) with exactly one added AND clause;
-- the down migration restores the 037 body verbatim. Only v_stats_nodes is
-- recreated — the column set is unchanged, so the dependent v_stats_network
-- needs no drop/recreate.

CREATE OR REPLACE VIEW skynet.v_stats_nodes AS
SELECT DISTINCT ON (chain_id, name) *
FROM (
SELECT
  n.name,
  n.chain_id,
  n.network,
  COALESCE(NULLIF(n.node_ip, ''), host(n.ipv4)) AS node_ip,
  n.coinbase,
  n.client_type,
  n.client_version,
  -- #515: height 0 = unknown (unsynced reporters), not a real height
  NULLIF(COALESCE(lm.block_height, n.block_height), 0) AS block_height,
  COALESCE(lm.block_hash,   n.block_hash)      AS block_hash,
  COALESCE(lm.peer_count,   n.peer_count)      AS peer_count,
  COALESCE(lm.tx_pool_pending, n.pending_tx)   AS pending_tx,
  lm.gas_price,
  lm.rpc_latency_ms,
  COALESCE(lm.is_syncing,   n.is_syncing)      AS is_syncing,
  (n.is_active AND n.last_seen >= NOW() - INTERVAL '5 minutes') AS is_active,
  n.mining,
  n.uptime_percent,
  n.last_committed_number,
  n.last_committed_round,
  n.last_committed_hash,
  -- #537: clamp at 0 — insert order can make block_received_at precede
  -- first_seen_at by a few ms for the first reporter of a block.
  -- #608: NULL for nodes outside the 5-minute liveness window — dead nodes
  -- must not shape the network AVG, the histogram, or the table cell.
  CASE
    WHEN sb.first_seen_at IS NOT NULL AND lm.block_received_at IS NOT NULL
         AND n.last_seen >= NOW() - INTERVAL '5 minutes'
    THEN GREATEST(0, EXTRACT(EPOCH FROM (lm.block_received_at - sb.first_seen_at)) * 1000)
  END                                          AS propagation_ms,
  n.location_lat,
  n.location_lng,
  n.location_country,
  n.last_seen
FROM skynet.nodes n
LEFT JOIN LATERAL (
  SELECT
    m.block_height,
    m.block_hash,
    m.peer_count,
    m.tx_pool_pending,
    m.gas_price,
    m.rpc_latency_ms,
    m.is_syncing,
    m.block_received_at
  FROM skynet.node_metrics m
  WHERE m.node_id = n.id
  ORDER BY m.collected_at DESC
  LIMIT 1
) lm ON true
LEFT JOIN skynet.stats_blocks sb
  ON sb.chain_id = n.chain_id
 AND sb.hash     = lm.block_hash
) dedup_base
ORDER BY chain_id, name,
         (block_height IS NULL), block_height DESC NULLS LAST, last_seen DESC NULLS LAST;
