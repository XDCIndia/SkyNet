-- Rollback for issue #671 (migration 201): drop the chain usage rollup
-- storage.
DROP TABLE IF EXISTS skynet.chain_usage_rollups;
