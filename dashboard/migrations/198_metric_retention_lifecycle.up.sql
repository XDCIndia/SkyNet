-- Migration 198: Metric Retention Lifecycle (Issue #681)
--
-- Adds the storage half of the metric retention lifecycle:
--
--   skynet.node_metrics_hourly   — 1-hour downsampling rollups of the raw
--                                  skynet.node_metrics samples. Raw 1-minute
--                                  data is aggregated here after a
--                                  configurable window (METRICS_ROLLUP_AFTER_HOURS,
--                                  default 24 h) and becomes the warm tier.
--   skynet.cold_tier_exports     — manifest ledger for rollup ranges exported
--                                  to the S3-compatible cold tier. The read
--                                  path uses it to locate cold objects without
--                                  LIST calls; the retention script uses it to
--                                  prove data is archived before deleting.
--   skynet.rollup_node_metrics_1h(p_older_than)
--                              — rollup policy function. Idempotently
--                                  aggregates complete hour buckets older than
--                                  p_older_than into node_metrics_hourly. Only
--                                  buckets with new raw samples since the last
--                                  rollup are recomputed (incremental), and the
--                                  upsert makes reruns safe.
--
-- Raw-data deletion stays owned by skynet.cleanup_old_metrics() (migration 018,
-- 90 days) — this migration adds no second retention policy (#456 lesson).
-- scripts/data-retention.sh now guards its raw deletes on the presence of the
-- matching hourly rollup, so the lifecycle order is always:
-- raw → rolled up → (aged out of hot window) → exported to S3 → deleted.
--
-- Coordinates with docs/TIMESCALEDB.md: when TimescaleDB is installed the raw
-- hypertable/compression from migration 021 still applies; these rollups are
-- plain tables so they work with or without the extension.

-- 1. Warm tier: 1-hour rollups of skynet.node_metrics
CREATE TABLE IF NOT EXISTS skynet.node_metrics_hourly (
  node_id             UUID NOT NULL REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  bucket              TIMESTAMPTZ NOT NULL,  -- hour start (date_trunc('hour', collected_at))
  sample_count        INT NOT NULL,
  avg_block_height    BIGINT,
  max_block_height    BIGINT,
  avg_sync_percent    DOUBLE PRECISION,
  avg_peer_count      DOUBLE PRECISION,
  min_peer_count      INT,
  max_peer_count      INT,
  avg_cpu_percent     DOUBLE PRECISION,
  max_cpu_percent     DOUBLE PRECISION,
  avg_memory_percent  DOUBLE PRECISION,
  max_memory_percent  DOUBLE PRECISION,
  avg_disk_percent    DOUBLE PRECISION,
  max_disk_percent    DOUBLE PRECISION,
  avg_rpc_latency_ms  DOUBLE PRECISION,
  max_rpc_latency_ms  DOUBLE PRECISION,
  avg_tps             DOUBLE PRECISION,
  avg_chain_data_size BIGINT,
  avg_database_size   BIGINT,
  avg_disk_read_bps   DOUBLE PRECISION,
  avg_disk_write_bps  DOUBLE PRECISION,
  avg_disk_iops       DOUBLE PRECISION,
  avg_net_rx_bps      DOUBLE PRECISION,
  avg_net_tx_bps      DOUBLE PRECISION,
  rolled_up_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (node_id, bucket)
);

CREATE INDEX IF NOT EXISTS idx_node_metrics_hourly_bucket
  ON skynet.node_metrics_hourly (bucket);

-- 2. Cold tier: manifest of rollup ranges exported to S3-compatible storage
CREATE TABLE IF NOT EXISTS skynet.cold_tier_exports (
  id           BIGSERIAL PRIMARY KEY,
  tier         VARCHAR(20) NOT NULL DEFAULT 's3',
  bucket_name  VARCHAR(255) NOT NULL,
  object_key   TEXT NOT NULL UNIQUE,
  range_start  TIMESTAMPTZ NOT NULL,  -- inclusive
  range_end    TIMESTAMPTZ NOT NULL,  -- exclusive
  row_count    BIGINT NOT NULL,
  byte_size    BIGINT NOT NULL,
  sha256       CHAR(64) NOT NULL,
  status       VARCHAR(20) NOT NULL DEFAULT 'exported' CHECK (status IN ('exported')),
  exported_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cold_tier_exports_range
  ON skynet.cold_tier_exports (range_start, range_end);

-- 3. Rollup policy: aggregate raw samples older than p_older_than into 1h buckets.
--    Incremental: a bucket is (re)computed only when it has raw samples newer
--    than the existing rollup's rolled_up_at. Returns buckets upserted.
CREATE OR REPLACE FUNCTION skynet.rollup_node_metrics_1h(
  p_older_than INTERVAL DEFAULT INTERVAL '24 hours'
)
RETURNS BIGINT AS $$
DECLARE
  v_rows BIGINT;
BEGIN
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
$$ LANGUAGE plpgsql;

COMMENT ON TABLE skynet.node_metrics_hourly IS
'Issue #681 warm tier: 1-hour rollups of skynet.node_metrics, maintained by skynet.rollup_node_metrics_1h(). Raw samples are deletable once their hour bucket exists here.';
COMMENT ON TABLE skynet.cold_tier_exports IS
'Issue #681 cold tier: manifest of node_metrics_hourly ranges exported to S3-compatible object storage. The read path resolves cold data through this ledger; retention deletes only exported ranges.';
COMMENT ON FUNCTION skynet.rollup_node_metrics_1h(INTERVAL) IS
'Issue #681 rollup policy: aggregates raw node_metrics older than the given interval into skynet.node_metrics_hourly. Incremental and idempotent. Called hourly by the MetricRetentionLifecycle job /api/cron/metric-retention.';
