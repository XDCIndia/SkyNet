-- Migration 195 (up): peer-chain fundamentals comparables (issue #678).
--
-- Daily snapshot of peer-chain fundamentals ingested from DefiLlama by
-- /api/cron/peer-fundamentals: TVL per chain in the comparable peer set plus
-- the derived comparables (rank, share of combined peer TVL, ratio vs the
-- median peer). /api/v1/analytics/peer-fundamentals reads the series back
-- for comparables analytics. One row per chain per day (upsert on
-- (snapshot_day, chain)) so a repeated cron call the same day just refreshes
-- values.

CREATE TABLE IF NOT EXISTS skynet.peer_chain_fundamentals (
  id BIGSERIAL PRIMARY KEY,
  snapshot_day DATE NOT NULL,
  snapshot_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  chain VARCHAR(100) NOT NULL,
  tvl_usd NUMERIC(24, 2) NOT NULL DEFAULT 0,
  tvl_rank INT NOT NULL,
  share_of_peer_tvl NUMERIC(12, 8) NOT NULL DEFAULT 0,
  tvl_vs_median NUMERIC(16, 8) NOT NULL DEFAULT 0,
  UNIQUE (snapshot_day, chain)
);

CREATE INDEX IF NOT EXISTS idx_peer_chain_fundamentals_day
  ON skynet.peer_chain_fundamentals (snapshot_day DESC);
