-- Migration 023: nodes_block_hash_index
-- Down
DROP INDEX IF EXISTS skynet.idx_nodes_block_hash;
