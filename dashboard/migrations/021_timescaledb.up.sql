-- TimescaleDB Migration for XDCNetOwn
-- Converts skynet.node_metrics to a hypertable and adds compression.
--
-- #456: the previous version of this migration created a bare `node_metrics`
-- table in the `public` schema and converted THAT to a hypertable — a shadow
-- table that nothing reads or writes — while the real hot table,
-- skynet.node_metrics, stayed an ordinary table. This version:
--   * drops the shadow table (only when it matches the shadow shape),
--   * targets skynet.node_metrics (partition column: collected_at),
--   * installs NO retention policy here — retention is owned by migration 018
--     (skynet.cleanup_old_metrics, 90 days) so there is a single policy.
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

  -- 0. Drop the shadow table left by the pre-fix version of this migration.
  --    Guard on the shadow shape (a `time` column that skynet.node_metrics
  --    never had) so an unrelated public.node_metrics is never removed.
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name   = 'node_metrics'
      AND column_name  = 'time'
  ) THEN
    DROP TABLE IF EXISTS public.node_metrics;
    RAISE NOTICE '021_timescaledb: dropped public.node_metrics shadow table.';
  END IF;

  -- 1. Ensure the real table exists before touching it (created by 001).
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'skynet' AND table_name = 'node_metrics'
  ) THEN
    RAISE NOTICE '021_timescaledb: skynet.node_metrics not found — migration skipped.';
    RETURN;
  END IF;

  -- 2. TimescaleDB requires the partitioning column to be NOT NULL.
  UPDATE skynet.node_metrics SET collected_at = NOW() WHERE collected_at IS NULL;
  ALTER TABLE skynet.node_metrics ALTER COLUMN collected_at SET NOT NULL;

  -- 3. TimescaleDB requires any unique constraint (including the PRIMARY KEY
  --    on id) to include the partitioning column. Nothing upserts into
  --    node_metrics, so the constraint is dropped; id stays unique in practice
  --    via the BIGSERIAL sequence.
  ALTER TABLE skynet.node_metrics DROP CONSTRAINT IF EXISTS node_metrics_pkey;

  -- 4. Convert to hypertable (chunk interval: 1 day)
  PERFORM create_hypertable(
      'skynet.node_metrics',
      'collected_at',
      chunk_time_interval => INTERVAL '1 day',
      if_not_exists => TRUE,
      migrate_data  => TRUE
  );

  -- 5. Add compression policy (compress chunks older than 7 days)
  ALTER TABLE skynet.node_metrics SET (
      timescaledb.compress,
      timescaledb.compress_segmentby = 'node_id',
      timescaledb.compress_orderby = 'collected_at DESC'
  );

  PERFORM add_compression_policy('skynet.node_metrics', INTERVAL '7 days', if_not_exists => TRUE);

  -- 6. Useful index
  CREATE INDEX IF NOT EXISTS idx_node_metrics_node_collected
    ON skynet.node_metrics (node_id, collected_at DESC);

  -- NOTE: no TimescaleDB retention policy is installed here — retention is
  -- owned by skynet.cleanup_old_metrics() (migration 018, 90 days). Keeping a
  -- single retention mechanism avoids the 7d/90d conflict from #456.

  RAISE NOTICE '021_timescaledb: hypertable migration applied successfully.';
END
$$;
