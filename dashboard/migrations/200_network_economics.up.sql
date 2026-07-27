-- Migration 200 (up): network fee/revenue economics + price overlay (issue #674).
--
-- Storage for the network economics dashboard:
--   xdc_price_daily          — daily XDC/USD market snapshots ingested from
--                              CoinGecko by /api/cron/network-economics; also
--                              backs the USD price overlay toggle on the
--                              health charts (/analytics).
--   network_economics_daily  — per-day network economics computed by the same
--                              cron from skynet.chain_blocks (migration 199,
--                              gas used / tx counts), skynet.node_metrics
--                              (average gas price samples) and
--                              skynet.reward_ledger (migration 117, epoch
--                              rewards): fees in XDC and USD, masternode
--                              rewards issued vs fees burned, and net
--                              issuance. Served by /api/v1/economics.
--
-- One row per day in both tables (unique day keys) so a repeated cron call
-- the same day just refreshes values (idempotent upserts).

CREATE TABLE IF NOT EXISTS skynet.xdc_price_daily (
  id             BIGSERIAL PRIMARY KEY,
  price_day      DATE NOT NULL,
  price_usd      NUMERIC(20, 8) NOT NULL,
  market_cap_usd NUMERIC(24, 2),
  volume_24h_usd NUMERIC(24, 2),
  source         TEXT NOT NULL DEFAULT 'coingecko',
  snapshot_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (price_day)
);

CREATE INDEX IF NOT EXISTS idx_xdc_price_daily_day
  ON skynet.xdc_price_daily (price_day DESC);

COMMENT ON TABLE skynet.xdc_price_daily IS 'Daily XDC/USD market snapshots ingested from CoinGecko by /api/cron/network-economics (#674); backs USD valuation and the health-chart price overlay';

CREATE TABLE IF NOT EXISTS skynet.network_economics_daily (
  id                 BIGSERIAL PRIMARY KEY,
  day                DATE NOT NULL,
  epoch_start        INTEGER,
  epoch_end          INTEGER,
  block_count        INTEGER NOT NULL DEFAULT 0,
  tx_count           BIGINT NOT NULL DEFAULT 0,
  gas_used           NUMERIC(78, 0) NOT NULL DEFAULT 0,
  avg_gas_price_gwei NUMERIC(20, 8),
  fees_xdc           NUMERIC(30, 8),
  fees_usd           NUMERIC(30, 2),
  rewards_xdc        NUMERIC(30, 8) NOT NULL DEFAULT 0,
  rewards_usd        NUMERIC(30, 2),
  burned_xdc         NUMERIC(30, 8) NOT NULL DEFAULT 0,
  burned_usd         NUMERIC(30, 2),
  net_issuance_xdc   NUMERIC(30, 8),
  price_usd          NUMERIC(20, 8),
  computed_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (day)
);

CREATE INDEX IF NOT EXISTS idx_network_economics_daily_day
  ON skynet.network_economics_daily (day DESC);

COMMENT ON TABLE skynet.network_economics_daily IS 'Per-day network economics — fees (XDC/USD), masternode rewards issued vs fees burned, net issuance — computed by /api/cron/network-economics and served by /api/v1/economics (#674)';
