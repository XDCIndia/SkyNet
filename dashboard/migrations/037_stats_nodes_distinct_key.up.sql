-- Migration 037 (up): simplify v_stats_nodes DISTINCT ON key to (chain_id, name).
--
-- Migration 035 replaced nodes UNIQUE(name) with UNIQUE(name, chain_id) plus a
-- partial index for NULL-chain names, so the COALESCE(chain_id, -1) guard from
-- 031/032/034 is vestigial: Postgres DISTINCT ON treats NULLs as equal, so
-- plain (chain_id, name) groups identically. Live-verified before writing this
-- migration: simplified vs current definition select identical rows per group
-- (the only delta is propagation_ms, which is nondeterministic between any two
-- evaluations of even the same definition — lateral LIMIT 1 tie on
-- node_metrics.collected_at — and is unchanged by this migration).
--
-- Correction to the historical record: 031_stats_nodes_per_name.up.sql:11-13
-- claims "skynet.nodes enforces UNIQUE(name), so (chain, name) can only
-- collide on a cross-chain name reuse" — that premise was inverted by 035
-- (UNIQUE(name, chain_id)). Applied migrations are immutable; the correction
-- rides here.
--
-- View bodies are otherwise identical to 034 (the LIVE baseline — an earlier
-- revision of this file was authored against 032 and silently dropped 034's
-- GREATEST(0, …) propagation clamp and 033/034's fresh_chains/blocks_fresh;
-- caught by the pre-merge audit). Both views must be recreated together:
-- v_stats_network depends on v_stats_nodes.

DROP VIEW IF EXISTS skynet.v_stats_network;
DROP VIEW IF EXISTS skynet.v_stats_nodes;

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
  CASE
    WHEN sb.first_seen_at IS NOT NULL AND lm.block_received_at IS NOT NULL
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
-- #523: chains with at least one block passing the replay guards = fresh.
fresh_chains AS (
  SELECT DISTINCT chain_id FROM recent_blocks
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
      -- #515: same replay guards as recent_blocks — a backfilling node's
      -- historical blocks must not count toward "Top Miners"
      AND block_ts >= NOW() - INTERVAL '1 day'
      AND block_ts >= first_seen_at - INTERVAL '10 minutes'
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
  mc.top_miners,
  (fc.chain_id IS NOT NULL)                                         AS blocks_fresh
FROM skynet.v_stats_nodes v
LEFT JOIN block_times  bt ON bt.chain_id = v.chain_id
LEFT JOIN miner_counts mc ON mc.chain_id = v.chain_id
LEFT JOIN fresh_chains fc ON fc.chain_id = v.chain_id
WHERE v.chain_id IS NOT NULL
GROUP BY v.chain_id, bt.avg_block_time_ms, mc.top_miners, fc.chain_id;
