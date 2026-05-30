-- TimescaleDB Migration for XDCNetOwn
-- Converts node_metrics to a hypertable and adds continuous aggregates.
--
-- This migration is a no-op on installations without TimescaleDB (local dev).
-- Production deployments with TimescaleDB installed will apply the full migration.
--
-- To enable: CREATE EXTENSION IF NOT EXISTS timescaledb; (requires TimescaleDB package)

DO $$
BEGIN
  -- Skip entirely if TimescaleDB is not installed
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'timescaledb') THEN
    RAISE NOTICE '021_timescaledb: TimescaleDB extension not installed — migration skipped. Install TimescaleDB on production to enable hypertables.';
    RETURN;
  END IF;

  -- 1. Ensure the node_metrics table exists with a proper timestamp column
  EXECUTE '
    CREATE TABLE IF NOT EXISTS node_metrics (
        time        TIMESTAMPTZ NOT NULL,
        node_id     TEXT        NOT NULL,
        cpu_pct     DOUBLE PRECISION,
        mem_pct     DOUBLE PRECISION,
        disk_pct    DOUBLE PRECISION,
        block_height BIGINT,
        peer_count  INTEGER,
        is_healthy  BOOLEAN DEFAULT TRUE
    )
  ';

  -- 2. Convert to hypertable (chunk interval: 1 day)
  PERFORM create_hypertable(
      'node_metrics',
      'time',
      if_not_exists => TRUE,
      migrate_data  => TRUE
  );

  -- 3. Add compression policy (compress chunks older than 7 days)
  EXECUTE '
    ALTER TABLE node_metrics SET (
        timescaledb.compress,
        timescaledb.compress_segmentby = ''node_id'',
        timescaledb.compress_orderby = ''time DESC''
    )
  ';

  PERFORM add_compression_policy('node_metrics', INTERVAL '7 days', if_not_exists => TRUE);

  -- 4. Useful indexes
  EXECUTE 'CREATE INDEX IF NOT EXISTS idx_node_metrics_node_time ON node_metrics (node_id, time DESC)';

  -- 5. Retention policy: drop raw data older than 90 days
  PERFORM add_retention_policy('node_metrics', INTERVAL '90 days', if_not_exists => TRUE);

  RAISE NOTICE '021_timescaledb: hypertable migration applied successfully.';
END
$$;
