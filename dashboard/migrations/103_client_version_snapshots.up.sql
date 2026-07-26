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
-- Idempotent: table/index use IF NOT EXISTS; the constraint swap drops
-- (IF EXISTS) before re-adding, so a re-run converges.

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
