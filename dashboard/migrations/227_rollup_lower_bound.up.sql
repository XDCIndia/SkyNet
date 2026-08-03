-- 227: bound skynet.rollup_node_metrics_1h so it stops re-aggregating all history.
-- See the function comment for the failure it fixes.

CREATE OR REPLACE FUNCTION skynet.rollup_node_metrics_1h(p_older_than interval DEFAULT '24:00:00'::interval)
 RETURNS bigint
 LANGUAGE plpgsql
AS $function$
DECLARE
  v_rows BIGINT;
  v_since TIMESTAMPTZ;
BEGIN
  -- Lower bound: only re-aggregate buckets at or after the newest one already
  -- rolled up (minus one hour of overlap, so a partially-filled boundary bucket
  -- is recomputed and the ON CONFLICT upsert corrects it).
  --
  -- Without this the GROUP BY scanned every row older than p_older_than on
  -- EVERY hourly run — 34.4M rows and growing ~6.5M/day. It crossed
  -- DB_STATEMENT_TIMEOUT (30s) and then could not recover: each failure let
  -- the backlog grow, making the next attempt more expensive. Observed stalled
  -- from 2026-07-31 to 2026-08-03 with 'canceling statement due to statement
  -- timeout' every hour.
  --
  -- COALESCE to the table minimum on an empty warm tier so a fresh install
  -- still performs its initial full rollup.
  SELECT COALESCE(MAX(bucket) - INTERVAL '1 hour',
                  (SELECT MIN(collected_at) FROM skynet.node_metrics))
    INTO v_since
    FROM skynet.node_metrics_hourly;

  INSERT INTO skynet.node_metrics_hourly (
    node_id, bucket, sample_count,
    avg_block_height, max_block_height,
    avg_sync_percent,
    avg_peer_count, min_peer_count, max_peer_count,
    avg_cpu_percent, max_cpu_percent,
    avg_memory_percent, max_memory_percent,
    avg_disk_percent, max_disk_percent,
    avg_rpc_latency_ms, max_rpc_latency_ms,
    avg_tps,
    avg_chain_data_size, avg_database_size,
    avg_disk_read_bps, avg_disk_write_bps, avg_disk_iops,
    avg_net_rx_bps, avg_net_tx_bps
  )
  SELECT
    s.node_id,
    s.bucket,
    s.sample_count,
    s.avg_block_height,
    s.max_block_height,
    s.avg_sync_percent,
    s.avg_peer_count,
    s.min_peer_count,
    s.max_peer_count,
    s.avg_cpu_percent,
    s.max_cpu_percent,
    s.avg_memory_percent,
    s.max_memory_percent,
    s.avg_disk_percent,
    s.max_disk_percent,
    s.avg_rpc_latency_ms,
    s.max_rpc_latency_ms,
    s.avg_tps,
    s.avg_chain_data_size,
    s.avg_database_size,
    s.avg_disk_read_bps,
    s.avg_disk_write_bps,
    s.avg_disk_iops,
    s.avg_net_rx_bps,
    s.avg_net_tx_bps
  FROM (
    SELECT
      node_id,
      date_trunc('hour', collected_at) AS bucket,
      COUNT(*)::INT AS sample_count,
      AVG(block_height)::BIGINT AS avg_block_height,
      MAX(block_height) AS max_block_height,
      AVG(sync_percent) AS avg_sync_percent,
      AVG(peer_count) AS avg_peer_count,
      MIN(peer_count) AS min_peer_count,
      MAX(peer_count) AS max_peer_count,
      AVG(cpu_percent) AS avg_cpu_percent,
      MAX(cpu_percent) AS max_cpu_percent,
      AVG(memory_percent) AS avg_memory_percent,
      MAX(memory_percent) AS max_memory_percent,
      AVG(disk_percent) AS avg_disk_percent,
      MAX(disk_percent) AS max_disk_percent,
      AVG(rpc_latency_ms) AS avg_rpc_latency_ms,
      MAX(rpc_latency_ms) AS max_rpc_latency_ms,
      AVG(tps) AS avg_tps,
      AVG(chain_data_size)::BIGINT AS avg_chain_data_size,
      AVG(database_size)::BIGINT AS avg_database_size,
      AVG(disk_read_bps) AS avg_disk_read_bps,
      AVG(disk_write_bps) AS avg_disk_write_bps,
      AVG(disk_iops) AS avg_disk_iops,
      AVG(net_rx_bps) AS avg_net_rx_bps,
      AVG(net_tx_bps) AS avg_net_tx_bps,
      MAX(collected_at) AS last_sample_at
    FROM skynet.node_metrics
    WHERE collected_at < date_trunc('hour', NOW()) - p_older_than
      AND collected_at >= v_since
    GROUP BY node_id, date_trunc('hour', collected_at)
  ) s
  LEFT JOIN skynet.node_metrics_hourly h
    ON h.node_id = s.node_id AND h.bucket = s.bucket
  WHERE h.bucket IS NULL OR s.last_sample_at > h.rolled_up_at
  ON CONFLICT (node_id, bucket) DO UPDATE SET
    sample_count       = EXCLUDED.sample_count,
    avg_block_height   = EXCLUDED.avg_block_height,
    max_block_height   = EXCLUDED.max_block_height,
    avg_sync_percent   = EXCLUDED.avg_sync_percent,
    avg_peer_count     = EXCLUDED.avg_peer_count,
    min_peer_count     = EXCLUDED.min_peer_count,
    max_peer_count     = EXCLUDED.max_peer_count,
    avg_cpu_percent    = EXCLUDED.avg_cpu_percent,
    max_cpu_percent    = EXCLUDED.max_cpu_percent,
    avg_memory_percent = EXCLUDED.avg_memory_percent,
    max_memory_percent = EXCLUDED.max_memory_percent,
    avg_disk_percent   = EXCLUDED.avg_disk_percent,
    max_disk_percent   = EXCLUDED.max_disk_percent,
    avg_rpc_latency_ms = EXCLUDED.avg_rpc_latency_ms,
    max_rpc_latency_ms = EXCLUDED.max_rpc_latency_ms,
    avg_tps            = EXCLUDED.avg_tps,
    avg_chain_data_size = EXCLUDED.avg_chain_data_size,
    avg_database_size  = EXCLUDED.avg_database_size,
    avg_disk_read_bps  = EXCLUDED.avg_disk_read_bps,
    avg_disk_write_bps = EXCLUDED.avg_disk_write_bps,
    avg_disk_iops      = EXCLUDED.avg_disk_iops,
    avg_net_rx_bps     = EXCLUDED.avg_net_rx_bps,
    avg_net_tx_bps     = EXCLUDED.avg_net_tx_bps,
    rolled_up_at       = NOW();

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows;
END;
$function$


