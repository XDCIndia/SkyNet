-- Migration 204 (up): Exchange reserve, whale-flow and dormancy monitoring
-- (Issue #676)
--
-- Storage written by the ExchangeFlowsPoller (dashboard/lib/exchange-flows.ts)
-- and read by the /api/v1/exchange-flows routes:
--
--   exchange_wallets           — registry of labeled exchange hot/cold
--                                wallets. The poller snapshots each wallet's
--                                balance every cycle and fires an
--                                'exchange_reserve' alert when the balance
--                                drops >= reserve_drop_threshold_pct between
--                                consecutive polls (0 = disabled).
--   exchange_reserve_snapshots — per-cycle balance history per wallet, the
--                                time series behind the reserve panel.
--   whale_flow_events          — large native-XDC transfers found while
--                                scanning blocks. Classified as
--                                'exchange_inflow' / 'exchange_outflow' when a
--                                watched exchange wallet is the counterparty,
--                                otherwise 'whale_transfer' when the amount
--                                clears the chain-wide default threshold.
--   dormancy_watches           — addresses watched for dormant-wallet wakes.
--                                The first observed send baselines
--                                last_active_*; a later send after a gap of
--                                >= dormant_after_days fires a
--                                'dormancy_wake' alert.
--   exchange_flow_state        — per-chain block-scan cursor shared by the
--                                whale-flow and dormancy scanners.
--
-- Watchlist entries are managed via /api/v1/exchange-flows/wallets and
-- /api/v1/exchange-flows/dormancy — no code change is needed to watch a new
-- wallet. No wallets are pre-seeded: there is no verified on-chain registry
-- of XDC exchange wallets to ship.
--
-- Idempotent. Rollback: 204_exchange_flows.down.sql

CREATE TABLE IF NOT EXISTS skynet.exchange_wallets (
  id                         BIGSERIAL PRIMARY KEY,
  address                    VARCHAR(42)  NOT NULL,
  label                      VARCHAR(120) NOT NULL,
  exchange                   VARCHAR(60)  NOT NULL,
  chain_id                   INT          NOT NULL DEFAULT 50,
  reserve_drop_threshold_pct NUMERIC(7,4) NOT NULL DEFAULT 0,
  whale_threshold_wei        NUMERIC(78,0) NOT NULL DEFAULT 0,
  severity                   VARCHAR(20)  NOT NULL DEFAULT 'warning',
  is_active                  BOOLEAN      NOT NULL DEFAULT TRUE,
  last_balance_wei           NUMERIC(78,0),
  last_balance_at            TIMESTAMPTZ,
  last_checked_block         BIGINT,
  last_error                 TEXT,
  consecutive_failures       INT          NOT NULL DEFAULT 0,
  created_at                 TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at                 TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT exchange_wallets_address_check
    CHECK (address ~ '^0x[0-9a-fA-F]{40}$'),
  CONSTRAINT exchange_wallets_reserve_drop_threshold_check
    CHECK (reserve_drop_threshold_pct >= 0 AND reserve_drop_threshold_pct <= 100),
  CONSTRAINT exchange_wallets_whale_threshold_check
    CHECK (whale_threshold_wei >= 0),
  CONSTRAINT exchange_wallets_severity_check
    CHECK (severity IN ('critical', 'warning', 'info'))
);

COMMENT ON TABLE skynet.exchange_wallets IS 'Labeled exchange hot/cold wallets monitored for reserve drops and whale flows; reserve_drop_threshold_pct 0 disables reserve alerts, whale_threshold_wei 0 uses the chain-wide default (#676)';

-- One watch per (chain, address) — re-POSTing the same wallet is a no-op
-- conflict instead of a duplicate poller target.
CREATE UNIQUE INDEX IF NOT EXISTS idx_exchange_wallets_dedup
  ON skynet.exchange_wallets (chain_id, lower(address));

CREATE INDEX IF NOT EXISTS idx_exchange_wallets_active
  ON skynet.exchange_wallets (is_active)
  WHERE is_active;

CREATE TABLE IF NOT EXISTS skynet.exchange_reserve_snapshots (
  id            BIGSERIAL PRIMARY KEY,
  wallet_id     BIGINT       NOT NULL REFERENCES skynet.exchange_wallets(id) ON DELETE CASCADE,
  chain_id      INT          NOT NULL,
  balance_wei   NUMERIC(78,0) NOT NULL,
  block_number  BIGINT,
  taken_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE skynet.exchange_reserve_snapshots IS 'Per-poll balance history for watched exchange wallets; the reserve time series behind /api/v1/exchange-flows (#676)';

CREATE INDEX IF NOT EXISTS idx_exchange_reserve_snapshots_wallet_time
  ON skynet.exchange_reserve_snapshots (wallet_id, taken_at DESC);

CREATE TABLE IF NOT EXISTS skynet.whale_flow_events (
  id                 BIGSERIAL PRIMARY KEY,
  chain_id           INT          NOT NULL,
  tx_hash            VARCHAR(66)  NOT NULL,
  block_number       BIGINT       NOT NULL,
  from_address       VARCHAR(42)  NOT NULL,
  to_address         VARCHAR(42),
  amount_wei         NUMERIC(78,0) NOT NULL,
  flow_type          VARCHAR(20)  NOT NULL,
  exchange_wallet_id BIGINT       REFERENCES skynet.exchange_wallets(id) ON DELETE SET NULL,
  detected_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT whale_flow_events_tx_hash_check
    CHECK (tx_hash ~ '^0x[0-9a-fA-F]{64}$'),
  CONSTRAINT whale_flow_events_flow_type_check
    CHECK (flow_type IN ('exchange_inflow', 'exchange_outflow', 'whale_transfer')),
  CONSTRAINT whale_flow_events_amount_check
    CHECK (amount_wei > 0)
);

COMMENT ON TABLE skynet.whale_flow_events IS 'Large native-XDC transfers detected by the ExchangeFlowsPoller block scan; deduped on (chain_id, tx_hash, flow_type) so a re-scan never double-alerts (#676)';

-- A tx touching a watched exchange wallet on both sides can legitimately
-- produce both an inflow and an outflow row — hence flow_type in the dedup key.
CREATE UNIQUE INDEX IF NOT EXISTS idx_whale_flow_events_dedup
  ON skynet.whale_flow_events (chain_id, tx_hash, flow_type);

CREATE INDEX IF NOT EXISTS idx_whale_flow_events_block
  ON skynet.whale_flow_events (chain_id, block_number DESC);

CREATE TABLE IF NOT EXISTS skynet.dormancy_watches (
  id                  BIGSERIAL PRIMARY KEY,
  address             VARCHAR(42)  NOT NULL,
  label               VARCHAR(120) NOT NULL,
  chain_id            INT          NOT NULL DEFAULT 50,
  dormant_after_days  INT          NOT NULL DEFAULT 90,
  min_amount_wei      NUMERIC(78,0) NOT NULL DEFAULT 0,
  severity            VARCHAR(20)  NOT NULL DEFAULT 'warning',
  is_active           BOOLEAN      NOT NULL DEFAULT TRUE,
  last_active_block   BIGINT,
  last_active_at      TIMESTAMPTZ,
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT dormancy_watches_address_check
    CHECK (address ~ '^0x[0-9a-fA-F]{40}$'),
  CONSTRAINT dormancy_watches_dormant_after_days_check
    CHECK (dormant_after_days > 0),
  CONSTRAINT dormancy_watches_min_amount_check
    CHECK (min_amount_wei >= 0),
  CONSTRAINT dormancy_watches_severity_check
    CHECK (severity IN ('critical', 'warning', 'info'))
);

COMMENT ON TABLE skynet.dormancy_watches IS 'Addresses watched for dormant-wallet wakes: the first observed send baselines last_active_*, a later send after >= dormant_after_days of silence fires a dormancy_wake alert (#676)';

CREATE UNIQUE INDEX IF NOT EXISTS idx_dormancy_watches_dedup
  ON skynet.dormancy_watches (chain_id, lower(address));

CREATE INDEX IF NOT EXISTS idx_dormancy_watches_active
  ON skynet.dormancy_watches (is_active)
  WHERE is_active;

CREATE TABLE IF NOT EXISTS skynet.exchange_flow_state (
  chain_id           INT PRIMARY KEY,
  last_scanned_block BIGINT,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE skynet.exchange_flow_state IS 'Per-chain block-scan cursor shared by the whale-flow and dormancy scanners; NULL until the first cycle baselines at the chain tip (#676)';
