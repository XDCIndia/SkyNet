-- Migration 101 (up): alert silences (Issue #496).
--
-- Operator-managed noise control for the alert trigger engine: rows in
-- skynet.alert_silences suppress matching alert candidates between starts_at
-- and ends_at (no skynet.alerts row, no WS/notification fan-out). A silence
-- whose matchers only constrain node_id doubles as a per-node maintenance
-- window.
--
-- matchers is an Alertmanager-style AND list:
--   [{"name":"node_id","value":"^devnet-","is_regex":true},
--    {"name":"type","value":"peer_drop"}]
-- Allowed matcher names: node_id, severity, type, fingerprint
-- (fingerprint = the engine dedup key, i.e. node_id or the divergence key).

CREATE TABLE IF NOT EXISTS skynet.alert_silences (
  id          BIGSERIAL PRIMARY KEY,
  matchers    JSONB        NOT NULL,
  starts_at   TIMESTAMPTZ  NOT NULL,
  ends_at     TIMESTAMPTZ  NOT NULL,
  reason      TEXT         NOT NULL DEFAULT '',
  created_by  VARCHAR(100) NOT NULL DEFAULT 'api',
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT alert_silences_valid_window CHECK (ends_at > starts_at)
);

-- Engine lookup path: "silences that are still relevant now" — expiry scan.
CREATE INDEX IF NOT EXISTS idx_alert_silences_ends_at
  ON skynet.alert_silences (ends_at);
CREATE INDEX IF NOT EXISTS idx_alert_silences_starts_at
  ON skynet.alert_silences (starts_at);

-- Grant permissions to the gateway role if it exists.
-- The role is present in production but not in local dev — skip silently if missing.
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'gateway') THEN
    GRANT ALL ON skynet.alert_silences TO gateway;
    GRANT USAGE, SELECT ON SEQUENCE skynet.alert_silences_id_seq TO gateway;
  END IF;
END
$$;
