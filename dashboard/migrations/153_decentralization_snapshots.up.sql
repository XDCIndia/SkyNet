-- Migration 153 (up): network decentralization index snapshots (issue #434).
--
-- Daily rollup of the composite decentralization report served by
-- /api/v1/network/decentralization: stake-weighted Nakamoto coefficient,
-- stake Gini, geo/ISP concentration (HHI), dominant client share and the
-- composite censorship-resistance score. The public dashboard page renders
-- historical trends from this table. One row per day (upsert on
-- snapshot_day) so a repeated cron call the same day just refreshes values.

CREATE TABLE IF NOT EXISTS skynet.decentralization_snapshots (
  id BIGSERIAL PRIMARY KEY,
  snapshot_day DATE NOT NULL,
  snapshot_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  masternode_count INT,
  total_stake_xdc NUMERIC(40,2),
  nakamoto_coefficient INT,
  supermajority_coefficient INT,
  stake_gini REAL,
  geo_hhi REAL,
  geo_top_country VARCHAR(5),
  geo_top_country_share REAL,
  asn_hhi REAL,
  top_asn VARCHAR(50),
  top_asn_share REAL,
  client_count INT,
  dominant_client VARCHAR(50),
  dominant_client_share REAL,
  censorship_score INT,
  peers_counted INT,
  nodes_counted INT,
  UNIQUE (snapshot_day)
);

CREATE INDEX IF NOT EXISTS idx_decentralization_snapshots_day
  ON skynet.decentralization_snapshots (snapshot_day DESC);
