-- 308 (#1363): size in bytes of the node's latest reported block (ethstats block.size; 0/absent = not reported).
-- Nullable, no default: ADD COLUMN stays metadata-only on the nodes table.
-- Node size (datadir) reuses datadir_bytes/datadir_measured_at (migration 300), now also written from ethstats stats.nodeSizeBytes.
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS block_size_bytes BIGINT;
