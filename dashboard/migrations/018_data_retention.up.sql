-- Migration 018: Data Retention Policy
-- Closes #228 — apply the cleanup function and maintenance_log that were
-- originally authored in 001_add_data_retention.sql but never picked up by
-- the runner (which requires *.up.sql / *.down.sql naming).
--
-- Strategy: one-shot DELETE approach.
--   pg_cron is not guaranteed to be installed in every environment, and the
--   runner wraps each migration in a transaction (ruling out VACUUM inside the
--   function body for the initial run). A scheduled Node.js job
--   (services/background-jobs.ts) calls skynet.cleanup_old_metrics() daily,
--   which is already wired up. This migration ensures the function and log
--   table exist and performs an initial purge of out-of-window rows.
--
-- Retention windows (matching the original intent):
--   node_metrics    : 90 days
--   peer_snapshots  : 30 days
--   incidents       : 180 days (archived, not deleted)

-- 1. Ensure the maintenance log table exists
CREATE TABLE IF NOT EXISTS skynet.maintenance_log (
  id               SERIAL PRIMARY KEY,
  operation        VARCHAR(50)              NOT NULL,
  metrics_deleted  BIGINT,
  peers_deleted    BIGINT,
  incidents_archived BIGINT,
  executed_at      TIMESTAMPTZ DEFAULT NOW()
);

-- 2. Create (or replace) the cleanup function
CREATE OR REPLACE FUNCTION skynet.cleanup_old_metrics()
RETURNS TABLE (
  metrics_deleted    BIGINT,
  peers_deleted      BIGINT,
  incidents_archived BIGINT
) AS $$
DECLARE
  v_metrics_deleted    BIGINT;
  v_peers_deleted      BIGINT;
  v_incidents_archived BIGINT;
BEGIN
  -- Delete node_metrics older than 90 days
  DELETE FROM skynet.node_metrics
  WHERE collected_at < NOW() - INTERVAL '90 days';
  GET DIAGNOSTICS v_metrics_deleted = ROW_COUNT;

  -- Delete peer_snapshots older than 30 days
  DELETE FROM skynet.peer_snapshots
  WHERE collected_at < NOW() - INTERVAL '30 days';
  GET DIAGNOSTICS v_peers_deleted = ROW_COUNT;

  -- Resolve incidents older than 180 days.
  -- NOTE: skynet.incidents.status is constrained to (active, acknowledged, resolved).
  -- 'archived' is not a valid value, so long-lived incidents are marked 'resolved'.
  UPDATE skynet.incidents
  SET status = 'resolved'
  WHERE status NOT IN ('resolved')
    AND detected_at < NOW() - INTERVAL '180 days';
  GET DIAGNOSTICS v_incidents_archived = ROW_COUNT;

  -- Log the operation
  INSERT INTO skynet.maintenance_log
    (operation, metrics_deleted, peers_deleted, incidents_archived)
  VALUES
    ('cleanup_old_metrics', v_metrics_deleted, v_peers_deleted, v_incidents_archived);

  RETURN QUERY SELECT v_metrics_deleted, v_peers_deleted, v_incidents_archived;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION skynet.cleanup_old_metrics() IS
'Retention policy: node_metrics 90 d, peer_snapshots 30 d, incidents archived after 180 d.
Called daily by the Node.js background-jobs scheduler (services/background-jobs.ts).';

-- 3. Initial one-shot purge to evict any rows already outside the retention window
SELECT * FROM skynet.cleanup_old_metrics();
