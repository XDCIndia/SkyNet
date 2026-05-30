-- Migration 015 — Make incidents.fingerprint UNIQUE (where not null) so
-- ON CONFLICT (fingerprint) dedup in services/background-jobs.ts:resolveDivergence
-- works correctly (#227).
--
-- Migration 014 added fingerprint with only a NON-UNIQUE partial index:
--   idx_incidents_fingerprint_node_active ON (node_id, fingerprint, status)
-- Postgres requires a UNIQUE (or exclusion) constraint matching the ON CONFLICT
-- column list exactly. We need UNIQUE ON (fingerprint) WHERE fingerprint IS NOT NULL.
--
-- OPERATOR ACTION REQUIRED — apply before next deploy:
--   docker exec -i skynet-postgres psql -U skynet -d skynet \
--     < dashboard/migrations/015_incidents_fingerprint_unique.sql
--
-- Paranoia check — run this first; if it returns rows, resolve duplicates manually:
--   SELECT fingerprint, COUNT(*)
--     FROM skynet.incidents
--    WHERE fingerprint IS NOT NULL
--    GROUP BY 1
--   HAVING COUNT(*) > 1;

-- Drop the old non-unique partial index (replaced below).
DROP INDEX IF EXISTS skynet.idx_incidents_fingerprint_node_active;

-- Create a unique partial index on fingerprint (null-safe: nulls are excluded).
-- This satisfies ON CONFLICT (fingerprint) DO NOTHING in resolveDivergence.
CREATE UNIQUE INDEX IF NOT EXISTS idx_incidents_fingerprint_unique
  ON skynet.incidents (fingerprint)
  WHERE fingerprint IS NOT NULL;
