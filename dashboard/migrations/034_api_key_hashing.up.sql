-- Issue #443: hash node API keys at rest
-- Adds key_hash (SHA-256 hex) to skynet.api_keys and backfills it from the
-- existing plaintext `key` column. The app authenticates against key_hash
-- with a legacy plaintext fallback for rows created before this migration,
-- so existing agents keep working. New keys are stored hashed-only
-- (key column left NULL).

CREATE EXTENSION IF NOT EXISTS pgcrypto;

ALTER TABLE skynet.api_keys ADD COLUMN IF NOT EXISTS key_hash VARCHAR(64);

UPDATE skynet.api_keys
SET key_hash = encode(digest(key, 'sha256'), 'hex')
WHERE key_hash IS NULL;

-- New rows are stored hash-only, so the plaintext column must be nullable
ALTER TABLE skynet.api_keys ALTER COLUMN key DROP NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_api_keys_key_hash ON skynet.api_keys(key_hash);
