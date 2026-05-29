-- Migration 016: incidents_node_status_time_index
-- Down
DROP INDEX IF EXISTS skynet.idx_incidents_node_status_time;
