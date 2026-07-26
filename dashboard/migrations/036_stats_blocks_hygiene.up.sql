-- Migration 036: stats_blocks hygiene — freshness index, retention, and
-- restoration of the v_stats_charts block-time sanity guards lost in 034.
--
-- R9 findings:
--  1. v_stats_charts filters stats_blocks on first_seen_at every 10s tick and
--     again per block notify, but no index on first_seen_at exists — and the
--     table grows ~43k rows/day/chain with no DELETE anywhere. Add the index
--     and fold stats_blocks into skynet.cleanup_old_metrics() (7-day window;
--     every consumer filters to <= 1 day).
--  2. 034 rewrote v_stats_charts and dropped 030's block_time_ms guards
--     (block_ts > prev_ts AND delta <= 120s) and the `, hash` window
--     tiebreakers. With two hashes at one height (reorgs) the LAG pairing is
--     nondeterministic, and negative/huge block times became renderable.
--     block_ts is node-controlled, so this is also the view-level complement
--     to the ingest forgery guards (R9 PR 3).

-- 1. Freshness index for the hot view path. Leading column is first_seen_at:
--    neither v_stats_charts nor v_stats_network predicates on chain_id, and
--    the retention DELETE below filters on first_seen_at alone — a
--    (chain_id, first_seen_at) btree would seq-scan all three consumers.
CREATE INDEX IF NOT EXISTS idx_stats_blocks_first_seen
  ON skynet.stats_blocks (first_seen_at DESC);

-- 2. Retention: stats_blocks rows are only consumed within a 1-day window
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

COMMENT ON FUNCTION skynet.cleanup_old_metrics() IS
'Retention policy: node_metrics 90 d, peer_snapshots 30 d, incidents archived after 180 d,
stats_blocks 7 d (036). Called daily by the Node.js background-jobs scheduler
(services/background-jobs.ts).';

-- 3. Restore 030's block-time guards + hash tiebreakers in v_stats_charts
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
    AND block_ts >= NOW() - INTERVAL '1 day'
    AND block_ts >= first_seen_at - INTERVAL '10 minutes'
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

-- 4. Initial one-shot purge of out-of-window stats_blocks rows
SELECT * FROM skynet.cleanup_old_metrics();
