-- Issue #975: hash-at-rest migration (121) was never actually honored.
--
-- Migration 121 added skynet.api_keys.key_hash and backfilled it once, but
-- no verification path ever checked key_hash — lib/auth.ts, ws-server.ts and
-- lib/ethstats-auth.ts all kept comparing the plaintext `key` column, and
-- the two mint paths kept inserting rows with no key_hash. Verified in
-- production: all 3 currently active skynet.api_keys rows were created
-- AFTER 121 ran and have key_hash IS NULL.
--
-- This migration re-runs the 121 backfill (idempotent — WHERE key_hash IS
-- NULL) so every existing active row has a hash BEFORE the accompanying
-- app-code change (this PR) starts verifying against key_hash. Ordering
-- matters: the 3 live keys are in active use by the fleet right now, and if
-- verification required key_hash before these rows had one, ingestion would
-- stop. The app code additionally carries a time-boxed plaintext fallback
-- (`key_hash IS NULL AND key = $token`) as a safety net for exactly this
-- ordering risk — see lib/auth.ts, lib/ethstats-auth.ts, ws-server.ts. That
-- fallback should be removed once
-- `SELECT count(*) FROM skynet.api_keys WHERE is_active AND key_hash IS NULL`
-- is confirmed 0 in production (this migration should make it 0 the moment
-- it runs; the fallback only guards a deploy-order race, not a fixed grace
-- period).
--
-- This migration does not touch the column definitions themselves — 121
-- already made `key` nullable and created the unique index on key_hash —
-- it only ensures the data is actually populated, which is the part 121
-- shipped but the app never relied on.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

UPDATE skynet.api_keys
SET key_hash = encode(digest(key, 'sha256'), 'hex')
WHERE key_hash IS NULL AND key IS NOT NULL;
