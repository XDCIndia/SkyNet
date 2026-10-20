-- 251: opt-in HMAC request signing per API key (#1152). NULL secret = bearer only.
ALTER TABLE skynet.api_keys ADD COLUMN IF NOT EXISTS signing_secret TEXT;
ALTER TABLE skynet.api_keys ADD COLUMN IF NOT EXISTS require_signature BOOLEAN NOT NULL DEFAULT false;
