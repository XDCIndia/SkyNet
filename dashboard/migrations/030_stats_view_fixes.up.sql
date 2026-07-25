-- Migration 030 (up): stats view correctness + perf fixes (live /stats audit, round 1).
--
-- Audit evidence against the live DB (2026-07-25):
--   1. v_stats_nodes dedup key (chain_id, node_ip|name) collapsed multi-client
--      rigs onto one row chosen purely by last_seen: chain 34093 showed
--      best_block=0 (a reth follower) while 8 sibling nodes on the same IP sat
--      at ~8069+. Key gains COALESCE(client_type,'') and the ORDER BY now
--      prefers data quality: (block_height IS NULL), block_height DESC NULLS
--      LAST, then last_seen DESC NULLS LAST.
--   2. The latest-metrics subquery was DISTINCT ON (node_id) over the full
--      ~954k-row skynet.node_metrics (EXPLAIN ANALYZE: external-merge sort,
--      ~830ms). Replaced with LEFT JOIN LATERAL ... ORDER BY collected_at DESC
--      LIMIT 1, which rides idx_metrics_node_time (node_id, collected_at DESC)
--      at ~1ms per node.
--   3. Heartbeat-ingested nodes have node_ip = '' but a valid ipv4 inet;
--      node_ip is now COALESCE(NULLIF(n.node_ip,''), host(n.ipv4)).
--   4. is_active was the raw nodes.is_active flag, so long-dead nodes still
--      rendered Active; now derived as
--      (n.is_active AND n.last_seen >= NOW() - INTERVAL '5 minutes').
--   5. v_stats_network best_block/best_block_hash considered every node ever
--      seen: a fake smoke-test row (chain 50, block 81234567 / 0xdeadbeef,
--      last seen ~1h ago) and a 41-day-dead Apothem node (block 83047950) were
--      setting best_block. Both aggregates now FILTER on
--      last_seen >= NOW() - INTERVAL '5 minutes'.
--   6. Nodes syncing old history replay 2022 blocks into skynet.stats_blocks
--      with first_seen_at = now(), polluting the charts and avg block time.
--      recent_blocks / ranked CTEs additionally require
--      block_ts >= NOW() - INTERVAL '1 day'
--      AND block_ts >= first_seen_at - INTERVAL '10 minutes'.
--
-- Views are dropped and recreated in dependency order (v_stats_network depends
-- on v_stats_nodes). Column lists are unchanged — ws-server needs no change.

DROP VIEW IF EXISTS skynet.v_stats_network;
DROP VIEW IF EXISTS skynet.v_stats_charts;
DROP VIEW IF EXISTS skynet.v_stats_nodes;

CREATE OR REPLACE VIEW skynet.v_stats_nodes AS
SELECT DISTINCT ON (COALESCE(chain_id, -1), COALESCE(node_ip, name), COALESCE(client_type, '')) *
FROM (
SELECT
  n.name,
  n.chain_id,
  n.network,
  COALESCE(NULLIF(n.node_ip, ''), host(n.ipv4)) AS node_ip,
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
  (n.is_active AND n.last_seen >= NOW() - INTERVAL '5 minutes') AS is_active,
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
ORDER BY COALESCE(chain_id, -1), COALESCE(node_ip, name), COALESCE(client_type, ''),
         (block_height IS NULL), block_height DESC NULLS LAST, last_seen DESC NULLS LAST;

CREATE OR REPLACE VIEW skynet.v_stats_network AS
WITH recent_blocks AS (
  SELECT chain_id, number, hash, miner, block_ts,
         LAG(block_ts) OVER (PARTITION BY chain_id ORDER BY number, hash) AS prev_ts,
         ROW_NUMBER() OVER (PARTITION BY chain_id ORDER BY number DESC, hash) AS rn
  FROM skynet.stats_blocks
  WHERE number > 0
    AND block_ts > '2001-01-01'::timestamptz
    AND first_seen_at >= NOW() - INTERVAL '1 hour'
    AND block_ts >= NOW() - INTERVAL '1 day'
    AND block_ts >= first_seen_at - INTERVAL '10 minutes'
),
block_times AS (
  SELECT chain_id,
         AVG(EXTRACT(EPOCH FROM (block_ts - prev_ts)) * 1000) AS avg_block_time_ms
  FROM recent_blocks
  WHERE prev_ts IS NOT NULL
    AND block_ts > prev_ts
    AND block_ts - prev_ts <= INTERVAL '120 seconds'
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
      AND number > 0
      AND first_seen_at >= NOW() - INTERVAL '1 hour'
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
  MAX(v.block_height) FILTER (
    WHERE v.last_seen >= NOW() - INTERVAL '5 minutes'
  )                                                                 AS best_block,
  (ARRAY_AGG(v.block_hash ORDER BY v.block_height DESC NULLS LAST)
    FILTER (WHERE v.last_seen >= NOW() - INTERVAL '5 minutes'))[1]  AS best_block_hash,
  bt.avg_block_time_ms,
  AVG(v.propagation_ms) FILTER (WHERE v.propagation_ms BETWEEN 0 AND 60000)
                                                                    AS avg_propagation_ms,
  mc.top_miners
FROM skynet.v_stats_nodes v
LEFT JOIN block_times  bt ON bt.chain_id = v.chain_id
LEFT JOIN miner_counts mc ON mc.chain_id = v.chain_id
WHERE v.chain_id IS NOT NULL
GROUP BY v.chain_id, bt.avg_block_time_ms, mc.top_miners;

CREATE OR REPLACE VIEW skynet.v_stats_charts AS
WITH ranked AS (
  SELECT
    chain_id,
    number,
    hash,
    miner,
    difficulty,
    tx_count,
    gas_used,
    block_ts,
    first_seen_at,
    ROW_NUMBER() OVER (PARTITION BY chain_id ORDER BY number DESC, hash) AS rn,
    LAG(block_ts)  OVER (PARTITION BY chain_id ORDER BY number, hash)    AS prev_ts
  FROM skynet.stats_blocks
  WHERE number > 0
    AND block_ts > '2001-01-01'::timestamptz
    AND first_seen_at >= NOW() - INTERVAL '1 hour'
    AND block_ts >= NOW() - INTERVAL '1 day'
    AND block_ts >= first_seen_at - INTERVAL '10 minutes'
)
SELECT
  chain_id,
  number,
  hash,
  miner,
  CASE
    WHEN rn < 40 AND prev_ts IS NOT NULL
         AND block_ts > prev_ts
         AND block_ts - prev_ts <= INTERVAL '120 seconds'
    THEN EXTRACT(EPOCH FROM (block_ts - prev_ts)) * 1000
  END AS block_time_ms,
  difficulty,
  tx_count,
  gas_used,
  block_ts,
  first_seen_at
FROM ranked
WHERE rn <= 40;
