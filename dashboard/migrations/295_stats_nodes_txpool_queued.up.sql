-- #1207: expose tx_pool_queued per node in v_stats_nodes so /stats can show
-- the txpool (pending + queued). node_metrics.tx_pool_queued is written by the
-- heartbeat path (SkyOne agent txpool_status). The body is the migration-120
-- definition with one column APPENDED at the end, so CREATE OR REPLACE works
-- without dropping the dependent v_stats_network.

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
  lm.gas_used,
  lm.gas_limit,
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
  n.last_seen,
  -- #1207: txpool queued from the latest metrics row (agent txpool_status);
  -- NULL when the node never reported it — never a fabricated 0.
  lm.tx_pool_queued
FROM skynet.nodes n
LEFT JOIN LATERAL (
  SELECT
    m.block_height,
    m.block_hash,
    m.peer_count,
    m.tx_pool_pending,
    m.gas_price,
    m.gas_used,
    m.gas_limit,
    m.rpc_latency_ms,
    m.is_syncing,
    m.block_received_at,
    m.tx_pool_queued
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
