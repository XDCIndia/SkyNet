-- dashboard/migrations/017_incidents_node_status_time_index.sql
-- Composite index for per-node incident history queries.
-- Used by /api/v1/nodes/[id]/status, fleet panel, etc.
-- Note: CONCURRENTLY omitted because the migration runner wraps each file in BEGIN...COMMIT.
CREATE INDEX IF NOT EXISTS idx_incidents_node_status_time
  ON skynet.incidents (node_id, status, detected_at DESC);
