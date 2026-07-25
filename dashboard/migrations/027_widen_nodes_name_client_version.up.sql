-- Migration 027: widen_nodes_name_client_version
-- Up
-- Real client-reported values overflow varchar(100):
--   - besu reports its ethstats node name as the full 128-hex-char enode pubkey
--     ("0x2225f9ca...") = 130 chars
--   - geth-style client version strings embed the node name, e.g.
--     "XDC/oldxdc-v2.7.1-stable-<user>-sync-<ip>/v2.7.1-stable-0648a96a/darwin-arm64/go1.24.5"
--     which exceeds 100 chars on typical hostnames
-- The ethstats ingest upsert then fails with
-- "value too long for type character varying(100)" on every block/pending/stats
-- event and the node never updates. Widen both columns to 255.
-- skynet.v_stats_nodes (and v_stats_network, which reads it) depend on these
-- columns, so the views are dropped and re-created with the same definitions
-- as migration 025.

DROP VIEW IF EXISTS skynet.v_stats_network;
DROP VIEW IF EXISTS skynet.v_stats_nodes;

ALTER TABLE skynet.nodes
  ALTER COLUMN name TYPE varchar(255);

ALTER TABLE skynet.nodes
  ALTER COLUMN client_version TYPE varchar(255);

CREATE OR REPLACE VIEW skynet.v_stats_nodes AS
SELECT
  n.name,
  n.chain_id,
  n.network,
  n.node_ip,
  n.coinbase,
  n.client_type,
  n.client_version,
  COALESCE(lm.block_height, n.block_height)    AS block_height,
  COALESCE(lm.block_hash,   n.block_hash)      AS block_hash,
  COALESCE(lm.peer_count,   n.peer_count)      AS peer_count,
  COALESCE(lm.tx_pool_pending, n.pending_tx)   AS pending_tx,
  lm.gas_price,
  lm.rpc_latency_ms,
  COALESCE(lm.is_syncing,   n.is_syncing)      AS is_syncing,
  n.is_active,
  n.mining,
  n.uptime_percent,
  n.last_committed_number,
  n.last_committed_round,
  n.last_committed_hash,
  CASE
    WHEN sb.first_seen_at IS NOT NULL AND lm.block_received_at IS NOT NULL
    THEN EXTRACT(EPOCH FROM (lm.block_received_at - sb.first_seen_at)) * 1000
  END                                          AS propagation_ms,
  n.location_lat,
  n.location_lng,
  n.location_country,
  n.last_seen
FROM skynet.nodes n
LEFT JOIN (
  SELECT DISTINCT ON (node_id)
    node_id,
    block_height,
    block_hash,
    peer_count,
    tx_pool_pending,
    gas_price,
    rpc_latency_ms,
    is_syncing,
    block_received_at
  FROM skynet.node_metrics
  ORDER BY node_id, collected_at DESC
) lm ON lm.node_id = n.id
LEFT JOIN skynet.stats_blocks sb
  ON sb.chain_id = n.chain_id
 AND sb.hash     = lm.block_hash;

CREATE OR REPLACE VIEW skynet.v_stats_network AS
WITH block_times AS (
  SELECT chain_id,
         AVG(EXTRACT(EPOCH FROM (block_ts - prev_ts)) * 1000) AS avg_block_time_ms
  FROM (
    SELECT chain_id,
           block_ts,
           LAG(block_ts) OVER (PARTITION BY chain_id ORDER BY number) AS prev_ts
    FROM skynet.stats_blocks
  ) d
  WHERE prev_ts IS NOT NULL
  GROUP BY chain_id
),
miner_counts AS (
  SELECT chain_id,
         jsonb_agg(
           jsonb_build_object('miner', miner, 'blocks', blocks)
           ORDER BY blocks DESC, miner
         ) AS top_miners
  FROM (
    SELECT chain_id,
           miner,
           COUNT(*) AS blocks,
           ROW_NUMBER() OVER (PARTITION BY chain_id ORDER BY COUNT(*) DESC, miner) AS rn
    FROM skynet.stats_blocks
    WHERE miner IS NOT NULL
    GROUP BY chain_id, miner
  ) m
  WHERE rn <= 5
  GROUP BY chain_id
)
SELECT
  v.chain_id,
  COUNT(*)                                                          AS node_count,
  COUNT(*) FILTER (
    WHERE v.is_active AND v.last_seen >= NOW() - INTERVAL '5 minutes'
  )                                                                 AS active_count,
  COUNT(*) FILTER (
    WHERE v.is_syncing AND v.last_seen >= NOW() - INTERVAL '5 minutes'
  )                                                                 AS syncing_count,
  COUNT(*) FILTER (
    WHERE v.last_seen IS NULL OR v.last_seen < NOW() - INTERVAL '5 minutes'
  )                                                                 AS offline_count,
  MAX(v.block_height)                                               AS best_block,
  (ARRAY_AGG(v.block_hash ORDER BY v.block_height DESC NULLS LAST))[1]
                                                                    AS best_block_hash,
  bt.avg_block_time_ms,
  AVG(v.propagation_ms)                                             AS avg_propagation_ms,
  mc.top_miners
FROM skynet.v_stats_nodes v
LEFT JOIN block_times  bt ON bt.chain_id = v.chain_id
LEFT JOIN miner_counts mc ON mc.chain_id = v.chain_id
WHERE v.chain_id IS NOT NULL
GROUP BY v.chain_id, bt.avg_block_time_ms, mc.top_miners;
