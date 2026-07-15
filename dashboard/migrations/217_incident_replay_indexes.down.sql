-- Migration 026 rollback

DROP INDEX IF EXISTS skynet.idx_node_metrics_node_collected;
DROP INDEX IF EXISTS skynet.idx_alerts_node_created;
DROP INDEX IF EXISTS skynet.idx_alerts_created_at;
DROP INDEX IF EXISTS skynet.idx_incidents_node_detected;
DROP INDEX IF EXISTS skynet.idx_incidents_detected_at;
DROP INDEX IF EXISTS skynet.idx_command_queue_node_created;
DROP INDEX IF EXISTS skynet.idx_command_queue_created_at;
