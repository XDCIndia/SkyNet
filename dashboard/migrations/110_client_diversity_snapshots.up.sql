-- Migration 110 (up): daily client-diversity snapshots (issue #476).
--
-- The /stats ClientDiversity panel is live-only; the standalone
-- /clients/diversity page needs a historical trend. The diversity API route
-- upserts one row per (day, chain, client) on read (last write of the day
-- wins, so today's point evolves with the fleet), and the trend chart reads
-- this table back. Rows are tiny; retention is bounded by the 365-day query
-- window in the API.
--
-- chain_id uses the -1 = "all networks" sentinel, matching the
-- COALESCE(chain_id, -1) convention from migration 034.

CREATE TABLE IF NOT EXISTS skynet.client_diversity_snapshots (
  snapshot_date DATE          NOT NULL,
  chain_id      INTEGER       NOT NULL DEFAULT -1,
  client_key    TEXT          NOT NULL,
  client_name   TEXT          NOT NULL,
  node_count    INTEGER       NOT NULL CHECK (node_count >= 0),
  share_pct     NUMERIC(5,1)  NOT NULL CHECK (share_pct >= 0 AND share_pct <= 100),
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  PRIMARY KEY (snapshot_date, chain_id, client_key)
);

CREATE INDEX IF NOT EXISTS idx_client_diversity_snapshots_lookup
  ON skynet.client_diversity_snapshots (chain_id, snapshot_date);
