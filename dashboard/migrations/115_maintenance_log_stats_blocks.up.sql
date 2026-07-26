-- Migration 115: maintenance_log audit trail for stats_blocks retention
-- (tracker #17). 036 folded stats_blocks purges into cleanup_old_metrics()
-- but the log schema had no column for the count, so the purge volume was
-- invisible after the fact. Add the column and log it.
-- Up:   add stats_blocks_deleted + log it in cleanup_old_metrics().
-- Down: restore the 036 function body verbatim and drop the column.

ALTER TABLE skynet.maintenance_log
  ADD COLUMN IF NOT EXISTS stats_blocks_deleted BIGINT;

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
  v_stats_blocks_deleted BIGINT;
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

  -- Delete stats_blocks older than 7 days (036). All readers (v_stats_network,
  -- v_stats_charts) filter to <= 1 day; the table previously grew unbounded.
  DELETE FROM skynet.stats_blocks
  WHERE first_seen_at < NOW() - INTERVAL '7 days';
  GET DIAGNOSTICS v_stats_blocks_deleted = ROW_COUNT;

  -- Log the operation, including the stats_blocks purge count (115).
  INSERT INTO skynet.maintenance_log
    (operation, metrics_deleted, peers_deleted, incidents_archived, stats_blocks_deleted)
  VALUES
    ('cleanup_old_metrics', v_metrics_deleted, v_peers_deleted, v_incidents_archived, v_stats_blocks_deleted);

  RETURN QUERY SELECT v_metrics_deleted, v_peers_deleted, v_incidents_archived;
END;
$$ LANGUAGE plpgsql;
