-- Migration 022: add_nodes_block_hash
-- Down
ALTER TABLE skynet.nodes DROP COLUMN IF EXISTS block_hash;
