ALTER TABLE skynet.api_keys DROP COLUMN IF EXISTS require_signature;
ALTER TABLE skynet.api_keys DROP COLUMN IF EXISTS signing_secret;
