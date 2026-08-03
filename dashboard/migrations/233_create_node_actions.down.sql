-- Reverse of 233. Drops the node-action audit log.
--
-- Destructive: recorded restart/rollback/resync/add-peer history is lost.
DROP INDEX IF EXISTS skynet.idx_node_actions_node_time;
DROP TABLE IF EXISTS skynet.node_actions;
