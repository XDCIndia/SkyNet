-- 304: Dora-style block columns (#1267). All nullable, no defaults (chain_blocks is large);
-- old rows stay NULL. cl_size_bytes = byte length of the SSZ-encoded signed beacon block.
ALTER TABLE skynet.chain_blocks
  ADD COLUMN IF NOT EXISTS gas_limit BIGINT,
  ADD COLUMN IF NOT EXISTS blob_count SMALLINT,
  ADD COLUMN IF NOT EXISTS extra_data TEXT,
  ADD COLUMN IF NOT EXISTS slot BIGINT,
  ADD COLUMN IF NOT EXISTS cl_size_bytes INTEGER;
