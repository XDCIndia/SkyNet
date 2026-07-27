-- Migration 203 (up): OFAC/sanctions screening for validator and peer
-- addresses (Issue #669).
--
-- skynet.sanctions_screening_matches stores one row per (listed address,
-- observation) pair found by the sanctions screening worker
-- (lib/sanctions-screening.ts):
--
--   address          — the matched sanctions-list address (normalized
--                      lowercase 0x form; xdc-prefixed inputs are converted).
--   observation_kind — what was observed: 'validator_coinbase' or
--                      'validator_owner' (masternode_snapshots coinbase/owner)
--                      or 'peer_coinbase' (coinbase reported by an active
--                      fleet node in skynet.nodes).
--   severity         — 'critical' for validator-set hits, 'warning' for
--                      fleet peer coinbase hits.
--   source           — origin list: 'curated' or the list id.
--   list_entry       — optional list-entry label (e.g. the OFAC SDN
--                      "Digital Currency Address - ETH" designation tag).
--   node_id          — owning fleet node for peer observations; '' (empty
--                      string, not NULL) for validator-set observations so
--                      the upsert's ON CONFLICT target stays deterministic
--                      (NULLs never conflict in Postgres).
--   resolved_at      — set when the address is delisted or no longer
--                      observed; NULL while the match is active.
--
-- skynet.sanctions_screening_runs records one row per scan cycle, powering
-- the transparency stat on the decentralization panel (last screening time,
-- addresses screened, flagged counts).
--
-- Rollback: 203_sanctions_screening.down.sql

CREATE TABLE IF NOT EXISTS skynet.sanctions_screening_matches (
  id               BIGSERIAL PRIMARY KEY,
  address          TEXT         NOT NULL,
  observation_kind VARCHAR(32)  NOT NULL,
  severity         VARCHAR(16)  NOT NULL,
  source           TEXT         NOT NULL,
  list_entry       TEXT,
  node_id          TEXT         NOT NULL DEFAULT '',
  label            TEXT         NOT NULL DEFAULT '',
  first_seen_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  last_seen_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  resolved_at      TIMESTAMPTZ,
  CONSTRAINT sanctions_screening_matches_kind_check
    CHECK (observation_kind IN ('validator_coinbase', 'validator_owner', 'peer_coinbase')),
  CONSTRAINT sanctions_screening_matches_severity_check
    CHECK (severity IN ('critical', 'warning')),
  CONSTRAINT sanctions_screening_matches_unique
    UNIQUE (address, observation_kind, node_id)
);

-- The API and the stale-match sweep read active matches newest-first.
CREATE INDEX IF NOT EXISTS idx_sanctions_screening_matches_active
  ON skynet.sanctions_screening_matches (last_seen_at DESC)
  WHERE resolved_at IS NULL;

CREATE TABLE IF NOT EXISTS skynet.sanctions_screening_runs (
  id                      BIGSERIAL PRIMARY KEY,
  screened_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  duration_ms             INTEGER,
  addresses_screened      INTEGER NOT NULL DEFAULT 0,
  validators_screened     INTEGER NOT NULL DEFAULT 0,
  peers_screened          INTEGER NOT NULL DEFAULT 0,
  list_entries            INTEGER NOT NULL DEFAULT 0,
  lists_fetched           INTEGER NOT NULL DEFAULT 0,
  lists_failed            INTEGER NOT NULL DEFAULT 0,
  flagged_count           INTEGER NOT NULL DEFAULT 0,
  flagged_validator_count INTEGER NOT NULL DEFAULT 0
);

-- The transparency stat reads only the latest run.
CREATE INDEX IF NOT EXISTS idx_sanctions_screening_runs_recent
  ON skynet.sanctions_screening_runs (screened_at DESC);

COMMENT ON TABLE skynet.sanctions_screening_matches IS 'Issue #669: sanctions-list matches against validator coinbase/owner and fleet peer coinbase addresses';
COMMENT ON TABLE skynet.sanctions_screening_runs IS 'Issue #669: per-scan screening run history powering the decentralization-panel transparency stat';
