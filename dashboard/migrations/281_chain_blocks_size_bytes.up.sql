-- 281: block size in bytes from eth_getBlockByNumber (#1175). Old rows stay NULL.
ALTER TABLE skynet.chain_blocks ADD COLUMN IF NOT EXISTS size_bytes INTEGER;
