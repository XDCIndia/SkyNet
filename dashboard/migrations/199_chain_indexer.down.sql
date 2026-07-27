-- Rollback for issue #679 (migration 199): drop the chain-data indexer
-- storage in dependency-safe order.
DROP TABLE IF EXISTS skynet.chain_logs;
DROP TABLE IF EXISTS skynet.chain_transactions;
DROP TABLE IF EXISTS skynet.chain_blocks;
DROP TABLE IF EXISTS skynet.chain_indexer_contracts;
DROP TABLE IF EXISTS skynet.chain_indexer_state;
