-- Migration 025: stats_views
-- Up
-- Creates the three read views backing the consolidated XDCStats/ethstats
-- stats API + ws-server 10s broadcasts (issue #479, task T5):
--   - skynet.v_stats_nodes   — one row per node, latest metrics + propagation
--   - skynet.v_stats_network — per-chain fleet/network aggregates
--   - skynet.v_stats_charts  — last 40 blocks per chain for charts
-- All views are plain CREATE OR REPLACE VIEW (no materialized views), so this
-- migration is safe to re-run.

-- ─── Defensive column adds ───────────────────────────────────────────────────
-- The ethstats ingestion path (lib/ethstats-ingest.ts, PR #384) writes these
-- skynet.nodes columns and the live database already has them, but no numbered
-- migration creates them — the views below reference them, so add them here
-- idempotently. Types match the live schema dump (lib/db/schema.sql).
-- block_hash (canonical source: migrations 003 and 022), client_version
-- (canonical source: migration 002) and is_syncing (canonical source:
-- migration 009) are added defensively too so this migration also applies
-- cleanly on bootstrap-loaded schemas.
-- The DOWN migration intentionally does NOT drop these columns (they may hold
-- live data and may have pre-existed).

ALTER TABLE skynet.nodes
  ADD COLUMN IF NOT EXISTS network       VARCHAR(50),
  ADD COLUMN IF NOT EXISTS chain_id      BIGINT,
  ADD COLUMN IF NOT EXISTS client_type   VARCHAR(50),
  ADD COLUMN IF NOT EXISTS coinbase      VARCHAR(50),
  ADD COLUMN IF NOT EXISTS last_seen     TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_heartbeat TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS block_height  BIGINT,
  ADD COLUMN IF NOT EXISTS block_hash    VARCHAR(66),
  ADD COLUMN IF NOT EXISTS peer_count    INT,
  ADD COLUMN IF NOT EXISTS status        VARCHAR(20),
  ADD COLUMN IF NOT EXISTS client_version VARCHAR(100),
  ADD COLUMN IF NOT EXISTS is_syncing    BOOLEAN;

ALTER TABLE skynet.node_metrics
  ADD COLUMN IF NOT EXISTS block_hash    VARCHAR(66);

-- ─── skynet.v_stats_nodes ────────────────────────────────────────────────────
-- One row per node (ALL nodes, even without metrics). Latest metrics row per
-- node via DISTINCT ON (node_id) ... ORDER BY node_id, collected_at DESC,
-- which rides index idx_metrics_node_time (node_id, collected_at DESC).
-- propagation_ms = (node's latest block_received_at - stats_blocks.first_seen_at)
-- in milliseconds, matched on (chain_id, block hash) via the stats_blocks PK;
-- NULL when there is no matching stats_blocks row.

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

-- ─── skynet.v_stats_network ──────────────────────────────────────────────────
-- One row per chain_id seen in v_stats_nodes (chain_id NOT NULL).
--   active  = is_active AND last_seen within 5 minutes
--   syncing = is_syncing among recently-seen nodes
--   offline = last_seen older than 5 minutes or NULL
-- avg_block_time_ms comes from stats_blocks (avg of consecutive block_ts
-- deltas per chain, window-function subquery); top_miners is a jsonb array of
-- up to 5 {"miner","blocks"} objects per chain ordered by blocks desc.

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

-- ─── skynet.v_stats_charts ───────────────────────────────────────────────────
-- Last 40 blocks per chain_id from stats_blocks (ROW_NUMBER <= 40, rides
-- index idx_stats_blocks_chain_number (chain_id, number DESC)).
-- block_time_ms = block_ts - previous block's block_ts in milliseconds;
-- NULL for the oldest block in the 40-block window.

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
    ROW_NUMBER() OVER (PARTITION BY chain_id ORDER BY number DESC) AS rn,
    LAG(block_ts)  OVER (PARTITION BY chain_id ORDER BY number)    AS prev_ts
  FROM skynet.stats_blocks
)
SELECT
  chain_id,
  number,
  hash,
  miner,
  CASE
    WHEN rn < 40 AND prev_ts IS NOT NULL
    THEN EXTRACT(EPOCH FROM (block_ts - prev_ts)) * 1000
  END AS block_time_ms,
  difficulty,
  tx_count,
  gas_used,
  block_ts,
  first_seen_at
FROM ranked
WHERE rn <= 40;
