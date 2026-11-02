-- Migration 299: per-chain tip heartbeat for memory-only chains.
--
-- Chains with persistBlocks=false (lib/chains.ts) no longer write per-block
-- skynet.stats_blocks rows — their recent-blocks ticker/charts come from an
-- in-memory ring in ws-server. But the stalled-banner, the chain-tip route and
-- v_stats_network.blocks_fresh all derived liveness/tip-age from stats_blocks,
-- so those chains wrongly read "stalled" and every node read "Unmeasured".
--
-- chain_tip is ONE advance-only row per chain (not a pile-up): the latest
-- observed block number/hash/timestamp plus a last inter-block interval, upserted
-- by upsertEthstatsNode. It restores correct liveness/tip-age without storing
-- every block.
--
-- Up:   create chain_tip; fold it into v_stats_network (blocks_fresh and
--       avg_block_time_ms fall back to the heartbeat).
-- Down: drop the fallback from the view; drop chain_tip.

CREATE TABLE IF NOT EXISTS skynet.chain_tip (
  chain_id        INTEGER PRIMARY KEY,
  number          BIGINT NOT NULL,
  hash            TEXT,
  block_ts        TIMESTAMPTZ,
  block_period_ms DOUBLE PRECISION,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE skynet.chain_tip IS
  'One advance-only row per chain: latest observed block tip for chains that do '
  'not persist per-block stats_blocks rows (lib/chains.ts persistBlocks=false). '
  'Feeds v_stats_network.blocks_fresh/avg_block_time_ms and the chain-tip route '
  'so liveness/tip-age stay correct. Upserted by upsertEthstatsNode; bounded to '
  'one row per chain.';

-- blocks_fresh: true when the chain has a fresh stats_blocks row (persisted
--   chains) OR its chain_tip advanced within the last hour (memory-only chains).
-- avg_block_time_ms: fall back to the heartbeat's last inter-block interval when
--   stats_blocks has no block_times for the chain (cast to numeric to keep the
--   column type stable for CREATE OR REPLACE VIEW).
CREATE OR REPLACE VIEW skynet.v_stats_network AS
 WITH recent_blocks AS (
         SELECT stats_blocks.chain_id,
            stats_blocks.number,
            stats_blocks.hash,
            stats_blocks.miner,
            stats_blocks.block_ts,
            lag(stats_blocks.block_ts) OVER (PARTITION BY stats_blocks.chain_id ORDER BY stats_blocks.number, stats_blocks.hash) AS prev_ts,
            row_number() OVER (PARTITION BY stats_blocks.chain_id ORDER BY stats_blocks.number DESC, stats_blocks.hash) AS rn
           FROM skynet.stats_blocks
          WHERE ((stats_blocks.number > 0) AND (stats_blocks.block_ts > '2001-01-01 00:00:00+00'::timestamp with time zone) AND (stats_blocks.first_seen_at >= (now() - '01:00:00'::interval)) AND (stats_blocks.block_ts >= (now() - '1 day'::interval)) AND (stats_blocks.block_ts >= (stats_blocks.first_seen_at - '00:10:00'::interval)))
        ), fresh_chains AS (
         SELECT DISTINCT recent_blocks.chain_id
           FROM recent_blocks
        ), block_times AS (
         SELECT recent_blocks.chain_id,
            avg((EXTRACT(epoch FROM (recent_blocks.block_ts - recent_blocks.prev_ts)) * (1000)::numeric)) AS avg_block_time_ms
           FROM recent_blocks
          WHERE ((recent_blocks.prev_ts IS NOT NULL) AND (recent_blocks.block_ts > recent_blocks.prev_ts) AND ((recent_blocks.block_ts - recent_blocks.prev_ts) <= '00:02:00'::interval))
          GROUP BY recent_blocks.chain_id
        ), miner_counts AS (
         SELECT m.chain_id,
            jsonb_agg(jsonb_build_object('miner', m.miner, 'blocks', m.blocks) ORDER BY m.blocks DESC, m.miner) AS top_miners
           FROM ( SELECT stats_blocks.chain_id,
                    stats_blocks.miner,
                    count(*) AS blocks,
                    row_number() OVER (PARTITION BY stats_blocks.chain_id ORDER BY (count(*)) DESC, stats_blocks.miner) AS rn
                   FROM skynet.stats_blocks
                  WHERE ((stats_blocks.miner IS NOT NULL) AND (stats_blocks.number > 0) AND (stats_blocks.first_seen_at >= (now() - '01:00:00'::interval)) AND (stats_blocks.block_ts >= (now() - '1 day'::interval)) AND (stats_blocks.block_ts >= (stats_blocks.first_seen_at - '00:10:00'::interval)))
                  GROUP BY stats_blocks.chain_id, stats_blocks.miner) m
          WHERE (m.rn <= 5)
          GROUP BY m.chain_id
        )
 SELECT v.chain_id,
    count(*) AS node_count,
    count(*) FILTER (WHERE (v.is_active AND (v.last_seen >= (now() - '00:05:00'::interval)))) AS active_count,
    count(*) FILTER (WHERE (v.is_syncing AND (v.last_seen >= (now() - '00:05:00'::interval)))) AS syncing_count,
    count(*) FILTER (WHERE ((v.last_seen IS NULL) OR (v.last_seen < (now() - '00:05:00'::interval)))) AS offline_count,
    max(v.block_height) FILTER (WHERE (v.last_seen >= (now() - '00:05:00'::interval))) AS best_block,
    (array_agg(v.block_hash ORDER BY v.block_height DESC NULLS LAST) FILTER (WHERE (v.last_seen >= (now() - '00:05:00'::interval))))[1] AS best_block_hash,
    COALESCE(bt.avg_block_time_ms, ct.block_period_ms::numeric) AS avg_block_time_ms,
    avg(v.propagation_ms) FILTER (WHERE ((v.propagation_ms >= (0)::numeric) AND (v.propagation_ms <= (60000)::numeric))) AS avg_propagation_ms,
    mc.top_miners,
    ((fc.chain_id IS NOT NULL) OR (ct.updated_at >= (now() - '01:00:00'::interval))) AS blocks_fresh
   FROM ((((skynet.v_stats_nodes v
     LEFT JOIN block_times bt ON ((bt.chain_id = v.chain_id)))
     LEFT JOIN miner_counts mc ON ((mc.chain_id = v.chain_id)))
     LEFT JOIN fresh_chains fc ON ((fc.chain_id = v.chain_id)))
     LEFT JOIN skynet.chain_tip ct ON ((ct.chain_id = v.chain_id)))
  WHERE (v.chain_id IS NOT NULL)
  GROUP BY v.chain_id, bt.avg_block_time_ms, mc.top_miners, fc.chain_id, ct.block_period_ms, ct.updated_at;
