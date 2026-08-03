-- Reverse of 232. Drops the node error-report table.
--
-- Destructive: reported error history (including linked GitHub issue URLs)
-- is lost.
DROP INDEX IF EXISTS skynet.idx_node_errors_node_time;
DROP INDEX IF EXISTS skynet.idx_node_errors_node_type_time;
DROP TABLE IF EXISTS skynet.node_errors;
