-- Migration 111 (up): protocol-upgrade event descriptors (issue #502).
--
-- Metrika-style upgrade event dashboards need a persistent descriptor per
-- network upgrade / hard fork: target block (or time), per-client minimum
-- versions, and a lifecycle status. The event API
-- (/api/v1/network/upgrades) joins these rows with live node_metrics
-- client_version data for adoption tracking and countdowns.

CREATE TABLE IF NOT EXISTS skynet.protocol_upgrades (
  id SERIAL PRIMARY KEY,
  name VARCHAR(200) NOT NULL,
  network VARCHAR(20) NOT NULL DEFAULT 'mainnet',
  target_block BIGINT,
  target_time TIMESTAMPTZ,
  min_client_versions JSONB NOT NULL DEFAULT '{}'::jsonb, -- e.g. {"XDC": "v2.6.8"}
  status VARCHAR(20) NOT NULL DEFAULT 'scheduled'
    CHECK (status IN ('scheduled','active','completed','cancelled')),
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_protocol_upgrades_status
  ON skynet.protocol_upgrades(status, target_block);

-- Keep updated_at current on edits (function shipped in the base schema).
DROP TRIGGER IF EXISTS update_protocol_upgrades_updated_at ON skynet.protocol_upgrades;
CREATE TRIGGER update_protocol_upgrades_updated_at
  BEFORE UPDATE ON skynet.protocol_upgrades
  FOR EACH ROW
  EXECUTE FUNCTION skynet.update_updated_at_column();

INSERT INTO skynet.migrations (name) VALUES ('111_upgrade_events')
ON CONFLICT (name) DO NOTHING;
