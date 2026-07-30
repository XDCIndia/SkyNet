-- Plain DROP INDEX (not CONCURRENTLY): runner-compatible, see .up.sql note.
-- Tested on a throwaway clone of production: both drops completed in <0.2s
-- total (dropping an index is metadata-only, no table scan).
DROP INDEX IF EXISTS skynet.idx_node_metrics_host_telemetry;
DROP INDEX IF EXISTS skynet.idx_node_metrics_chain_event;
