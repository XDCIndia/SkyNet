-- Migration #193 — widen skynet.api_keys.key from VARCHAR(64) to VARCHAR(72).
--
-- generateSecureApiKey() in app/api/v1/nodes/register/route.ts produces
-- 'xdc_' + crypto.randomBytes(32).toString('hex') = 4 + 64 = 68 chars.
-- The previous VARCHAR(64) column rejected every fresh key with
-- "value too long for type character varying(64)", causing every public
-- node registration to fail.
--
-- 72 chars leaves a small margin for future prefix changes without
-- changing entropy.

ALTER TABLE skynet.api_keys
  ALTER COLUMN key TYPE VARCHAR(72);
