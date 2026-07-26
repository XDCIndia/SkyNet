-- Migration 115 DOWN: restore the 036 cleanup_old_metrics() body verbatim
-- (proven byte-identical to the live pre-115 definition apart from comments)
-- and drop the stats_blocks_deleted column.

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

  -- Log the operation. The log schema has no stats_blocks column; the three
  -- legacy counts are logged as before.
  INSERT INTO skynet.maintenance_log
    (operation, metrics_deleted, peers_deleted, incidents_archived)
  VALUES
    ('cleanup_old_metrics', v_metrics_deleted, v_peers_deleted, v_incidents_archived);

  RETURN QUERY SELECT v_metrics_deleted, v_peers_deleted, v_incidents_archived;
END;
$$ LANGUAGE plpgsql;

ALTER TABLE skynet.maintenance_log
  DROP COLUMN IF EXISTS stats_blocks_deleted;
