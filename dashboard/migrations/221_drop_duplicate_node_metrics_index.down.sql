-- Down for 221. Re-creates idx_node_metrics_node_collected exactly as
-- migration 217 declared it, so rollback restores the pre-221 (duplicated)
-- state for testing purposes.

CREATE INDEX IF NOT EXISTS idx_node_metrics_node_collected
    ON skynet.node_metrics(node_id, collected_at DESC);
