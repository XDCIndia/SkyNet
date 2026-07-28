-- Migration 103 (up): client version adoption tracker (issue #490).
--
-- 1. skynet.client_version_snapshots — daily per-(chain, client, version,
--    source) node counts, written by /api/cron/client-version-snapshot.
--    Feeds the first-seen history that powers the "stale version" flag in
--    /api/v1/clients/adoption and future adoption-trend charts. `source`
--    matches the issue spec enum ('agent' | 'ethstats' | 'census'); the
--    'census' value is reserved for the network crawler once it lands.
--
-- 2. alert_rules.condition_type CHECK — adds 'stale_client_version' so
--    operators can create rules that fire when a node's reported client
--    version is threshold_value minor releases behind the latest version
--    seen on the network (evaluated in the heartbeat alert path).
--
-- 3. #795: alert_rules base "rich rule" columns (name, description,
--    condition_type, threshold_value, duration_minutes, severity,
--    updated_at). Migration 002 only ever created the original
--    type/condition/channels shape; on production these columns arrived out
--    of band (a schema.sql patch applied outside the migration ledger, long
--    before this migration existed) so nothing in this repo's migration set
--    ever created them — yet this migration (and 113/149/159 after it)
--    reference condition_type as if it already exists, so a fresh
--    `db:migrate` from 001 died here with `column "condition_type" does not
--    exist`. Backfilled defensively so a clean database converges to the
--    same shape production already has. No-op on production (columns exist).
--
-- 4. #795: alert_rules.type / condition / channels DROP NOT NULL. Migration
--    002 declared these NOT NULL, but production has run for years with the
--    "rich rule" shape (condition_type etc.) where rows created via that
--    path never populate the original type/condition/channels trio — so
--    production's copies of these columns are nullable. 113 (below in the
--    ledger) seeds default rules through the rich-rule columns only; on a
--    fresh database migration 002's NOT NULL made that INSERT crash with a
--    23502 violation. Relaxing here matches production's real constraint
--    state (verified: information_schema.columns shows is_nullable=YES for
--    all three on live skynet.alert_rules) and is a no-op there.
--
-- Idempotent: table/index/columns use IF NOT EXISTS; DROP NOT NULL is a
-- no-op if already nullable; the constraint swap drops (IF EXISTS) before
-- re-adding, so a re-run converges.

ALTER TABLE skynet.alert_rules
  ADD COLUMN IF NOT EXISTS name VARCHAR(100),
  ADD COLUMN IF NOT EXISTS description TEXT,
  ADD COLUMN IF NOT EXISTS condition_type VARCHAR(50),
  ADD COLUMN IF NOT EXISTS threshold_value NUMERIC(10,2),
  ADD COLUMN IF NOT EXISTS duration_minutes INT DEFAULT 5,
  ADD COLUMN IF NOT EXISTS severity VARCHAR(10) DEFAULT 'warning',
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

ALTER TABLE skynet.alert_rules
  ALTER COLUMN type DROP NOT NULL,
  ALTER COLUMN condition DROP NOT NULL,
  ALTER COLUMN channels DROP NOT NULL;

CREATE TABLE IF NOT EXISTS skynet.client_version_snapshots (
  id            BIGSERIAL PRIMARY KEY,
  snapshot_day  DATE        NOT NULL DEFAULT CURRENT_DATE,
  snapshot_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  chain_id      BIGINT      NOT NULL,
  client_key    TEXT        NOT NULL,
  version       TEXT        NOT NULL,
  node_count    INTEGER     NOT NULL DEFAULT 0,
  source        TEXT        NOT NULL DEFAULT 'agent'
                CHECK (source IN ('agent', 'ethstats', 'census')),
  UNIQUE (snapshot_day, chain_id, client_key, version, source)
);

CREATE INDEX IF NOT EXISTS idx_client_version_snapshots_trend
  ON skynet.client_version_snapshots (chain_id, client_key, snapshot_day);

ALTER TABLE skynet.alert_rules
  DROP CONSTRAINT IF EXISTS alert_rules_condition_type_check;

ALTER TABLE skynet.alert_rules
  ADD CONSTRAINT alert_rules_condition_type_check
  CHECK (condition_type IN (
    'node_offline',
    'sync_behind',
    'disk_usage',
    'peer_count',
    'cpu_usage',
    'memory_usage',
    'stale_client_version'
  ));
