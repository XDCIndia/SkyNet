-- Migration 187 (up): Threat-intel feed matches — persistent record of
-- observed infrastructure matching threat-intelligence indicators (Issue #687)
--
-- One row per (indicator, observation) pair found by the threat-intel scan
-- (lib/threat-intel.ts):
--
--   ioc_type / ioc_value — the matched indicator (ipv4 | domain | address,
--                          normalized lowercase).
--   severity / source    — alert severity and origin ('curated' or feed id).
--   observation_kind     — what was observed: 'peer_ip' (devp2p peer enode
--                          IP) or 'watched_address' (contract watch target).
--   node_id              — owning node for peer observations; '' (empty
--                          string, not NULL) for fleet-level observations so
--                          the upsert's ON CONFLICT target stays
--                          deterministic (NULLs never conflict in Postgres).
--   resolved_at          — set when the indicator is no longer observed
--                          (delisted or peer gone); NULL while the match is
--                          active.
--
-- Rollback: 187_threat_intel.down.sql

CREATE TABLE IF NOT EXISTS skynet.threat_intel_matches (
  id               BIGSERIAL PRIMARY KEY,
  ioc_type         VARCHAR(16)  NOT NULL,
  ioc_value        TEXT         NOT NULL,
  severity         VARCHAR(16)  NOT NULL,
  source           TEXT         NOT NULL,
  description      TEXT,
  observation_kind VARCHAR(32)  NOT NULL,
  node_id          TEXT         NOT NULL DEFAULT '',
  label            TEXT         NOT NULL DEFAULT '',
  first_seen_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  last_seen_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  resolved_at      TIMESTAMPTZ,
  CONSTRAINT threat_intel_matches_ioc_type_check
    CHECK (ioc_type IN ('ipv4', 'domain', 'address')),
  CONSTRAINT threat_intel_matches_severity_check
    CHECK (severity IN ('critical', 'warning')),
  CONSTRAINT threat_intel_matches_kind_check
    CHECK (observation_kind IN ('peer_ip', 'watched_address')),
  CONSTRAINT threat_intel_matches_unique
    UNIQUE (ioc_type, ioc_value, observation_kind, node_id)
);

-- The API and the stale-match sweep read active matches newest-first.
CREATE INDEX IF NOT EXISTS idx_threat_intel_matches_active
  ON skynet.threat_intel_matches (last_seen_at DESC)
  WHERE resolved_at IS NULL;

COMMENT ON TABLE skynet.threat_intel_matches IS 'Issue #687: threat-intel indicator matches against observed peer IPs and watched contract addresses';
