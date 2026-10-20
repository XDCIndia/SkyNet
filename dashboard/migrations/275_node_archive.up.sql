-- 275: auto-archive of silent nodes (#1154). Archiving sets archived_at AND
-- is_active=false (every fleet aggregate already filters is_active); no row or
-- metric is ever deleted, and restore reverses both.
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_nodes_archived_at ON skynet.nodes (archived_at) WHERE archived_at IS NOT NULL;

-- Singleton settings row: operators set the silence period or opt out.
CREATE TABLE IF NOT EXISTS skynet.fleet_archive_settings (
  id                 SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  archive_enabled    BOOLEAN NOT NULL DEFAULT TRUE,
  archive_after_days INTEGER NOT NULL DEFAULT 14 CHECK (archive_after_days BETWEEN 1 AND 3650),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO skynet.fleet_archive_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
