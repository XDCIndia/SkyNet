-- Migration 026 (up): sane block-time / propagation derivations for the stats views.
--
-- Live cutover (issue #479) exposed garbage client-reported timestamps in
-- skynet.stats_blocks: 1970-01-01 (ts=0) and genesis (number=0) reports from
-- reth/besu clients, 2020–2022 timestamps from nodes syncing old history.
-- Averaging block-time deltas over the full unbounded history produced absurd
-- values (e.g. avg block time of days). Classic ethstats shows RECENT chain
-- data only, so:
--   * only blocks first seen by SkyNet within the last hour, number > 0,
--     block_ts > '2001-01-01' are eligible (first_seen_at is our own receive
--     clock — client timestamps are untrusted);
--   * consecutive-block deltas are clamped to (0, 120s] so sync gaps and
--     garbage rows cannot skew the average (classic clients report ~2s on XDC);
--   * network avg propagation ignores nodes whose propagation is outside
--     [0, 60s] (syncing/behind nodes report hours).
-- Column names are unchanged — ws-server needs no change.

CREATE OR REPLACE VIEW skynet.v_stats_network AS
WITH recent_blocks AS (
  SELECT chain_id, number, hash, miner, block_ts,
         LAG(block_ts) OVER (PARTITION BY chain_id ORDER BY number, hash) AS prev_ts,
         ROW_NUMBER() OVER (PARTITION BY chain_id ORDER BY number DESC, hash) AS rn
  FROM skynet.stats_blocks
  WHERE number > 0
    AND block_ts > '2001-01-01'::timestamptz
    AND first_seen_at >= NOW() - INTERVAL '1 hour'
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
  MAX(v.block_height)                                               AS best_block,
  (ARRAY_AGG(v.block_hash ORDER BY v.block_height DESC NULLS LAST))[1]
                                                                    AS best_block_hash,
  bt.avg_block_time_ms,
  AVG(v.propagation_ms) FILTER (WHERE v.propagation_ms BETWEEN 0 AND 60000)
                                                                    AS avg_propagation_ms,
  mc.top_miners
FROM skynet.v_stats_nodes v
LEFT JOIN block_times  bt ON bt.chain_id = v.chain_id
LEFT JOIN miner_counts mc ON mc.chain_id = v.chain_id
WHERE v.chain_id IS NOT NULL
GROUP BY v.chain_id, bt.avg_block_time_ms, mc.top_miners;

-- Charts: last 40 FRESH blocks per chain (same eligibility rules), block_time_ms
-- clamped to (0, 120s]; out-of-range deltas render as NULL gaps instead of
-- garbage spikes.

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
