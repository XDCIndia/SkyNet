-- Migration 209 (up): custom query builder + shareable saved views
-- (Issue #632, Dune-style).
--
-- Storage for the query-builder subsystem (dashboard/lib/query-builder.ts and
-- the /api/v1/queries + /api/v1/shared-queries routes):
--
--   saved_queries — one row per saved view. `definition` is the JSONB query
--                   plan (dataset + dimensions/measures/filters/timeRange)
--                   that lib/query-builder.ts compiles into parameterised,
--                   allowlist-only SQL — raw SQL is never stored or executed.
--                   `share_token` is NULL for private views; when set it is a
--                   192-bit base64url token (same scheme as skynet.share_links,
--                   issue #500) that makes the view's RESULTS publicly
--                   readable via GET /api/v1/shared-queries/<token>. The token
--                   IS the capability; clearing it revokes the public link.
--
-- Idempotent. Rollback: 209_saved_queries.down.sql

CREATE TABLE IF NOT EXISTS skynet.saved_queries (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name        VARCHAR(120) NOT NULL,
  description TEXT,
  definition  JSONB NOT NULL,
  created_by  VARCHAR(100),
  share_token VARCHAR(32) UNIQUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE skynet.saved_queries IS 'Dune-style saved query-builder views; definition is an allowlisted query plan compiled to parameterised SQL (#632)';
COMMENT ON COLUMN skynet.saved_queries.share_token IS '192-bit base64url capability token; non-NULL makes results public at /api/v1/shared-queries/<token> (#632)';

-- Case-insensitive name dedup so the API can return 409 instead of doubles.
CREATE UNIQUE INDEX IF NOT EXISTS idx_saved_queries_name
  ON skynet.saved_queries (lower(name));
