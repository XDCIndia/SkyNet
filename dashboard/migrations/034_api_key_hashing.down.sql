-- Rollback for 034_api_key_hashing.up.sql
-- Rows created after 034 have no plaintext key and cannot be restored;
-- they are removed (agents must re-identify to receive a fresh key).

DROP INDEX IF EXISTS skynet.idx_api_keys_key_hash;

DELETE FROM skynet.api_keys WHERE key IS NULL;

ALTER TABLE skynet.api_keys ALTER COLUMN key SET NOT NULL;

ALTER TABLE skynet.api_keys DROP COLUMN IF EXISTS key_hash;
