ALTER TABLE skynet.chain_blocks
  DROP COLUMN IF EXISTS gas_limit,
  DROP COLUMN IF EXISTS blob_count,
  DROP COLUMN IF EXISTS extra_data,
  DROP COLUMN IF EXISTS slot,
  DROP COLUMN IF EXISTS cl_size_bytes;
