-- Migration 033 (up): expose chain freshness on v_stats_network (#523).
--
-- v_stats_network.best_block is derived from node-reported heights. A node can
-- report a years-old height with a fresh last_seen (observed 2026-07-25:
-- geth-mainnet-167.235.13.113 reporting 45.9M — April-2022 chain time — as the
-- mainnet "Best Block"). The replay guards already tell us whether a chain has
-- produced any genuinely fresh blocks; this surfaces that as a boolean so the
-- UI can badge the chain summary as stale instead of presenting an old height
-- as the live tip.
--
-- Only v_stats_network is recreated; v_stats_nodes is unchanged from 032 and
-- is left in place (dropping the dependent view is enough).

DROP VIEW IF EXISTS skynet.v_stats_network;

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
