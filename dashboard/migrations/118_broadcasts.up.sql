-- Migration 118 (up): foundation-to-operator network-wide broadcasts (#499).
--
-- Gives a foundation admin a way to publish a signed-in-spirit notice
-- ("upgrade to XDC v2.6.8 before epoch N") that surfaces as a dismissible
-- banner on every dashboard page via GET /api/v1/broadcasts/active.
-- Rows are admin-authored through POST /api/v1/broadcasts (admin API key)
-- and carry a visibility window (starts_at/ends_at) so scheduled and
-- expiring announcements need no manual cleanup.

CREATE TABLE IF NOT EXISTS skynet.broadcasts (
  id SERIAL PRIMARY KEY,
  title VARCHAR(200) NOT NULL,
  body TEXT NOT NULL,
  severity VARCHAR(20) NOT NULL DEFAULT 'info'
    CHECK (severity IN ('info', 'warning', 'critical')),
  link VARCHAR(500),
  starts_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ends_at TIMESTAMPTZ,
  created_by VARCHAR(200),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT broadcasts_window_check
    CHECK (ends_at IS NULL OR ends_at > starts_at)
);

-- Active-window lookups: /api/v1/broadcasts/active filters on
-- starts_at <= NOW() AND (ends_at IS NULL OR ends_at > NOW()).
CREATE INDEX IF NOT EXISTS idx_broadcasts_window
  ON skynet.broadcasts (starts_at, ends_at);

-- No self-registration here (#787): the runner (lib/db/migrate.ts) already
-- writes its own ledger row into skynet.schema_migrations after this file
-- succeeds. skynet.migrations is a legacy table created only by the
-- deprecated db:init:legacy schema dump, not by any migration, so inserting
-- into it here aborted a fresh `npm run db:migrate` run at this migration.
