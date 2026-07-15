-- Migration 026: Indexes for Incident Replay / Time Machine
-- Speeds up as-of queries against node_metrics, alerts, incidents, and command_queue.

CREATE INDEX IF NOT EXISTS idx_node_metrics_node_collected
    ON skynet.node_metrics(node_id, collected_at DESC);

CREATE INDEX IF NOT EXISTS idx_alerts_node_created
    ON skynet.alerts(node_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_alerts_created_at
    ON skynet.alerts(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_incidents_node_detected
    ON skynet.incidents(node_id, detected_at DESC);

CREATE INDEX IF NOT EXISTS idx_incidents_detected_at
    ON skynet.incidents(detected_at DESC);

CREATE INDEX IF NOT EXISTS idx_command_queue_node_created
    ON skynet.command_queue(node_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_command_queue_created_at
    ON skynet.command_queue(created_at DESC);
