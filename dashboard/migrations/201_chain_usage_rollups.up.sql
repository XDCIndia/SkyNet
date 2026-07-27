-- Issue #671: Chain usage rollups — daily/weekly/monthly active and new
-- addresses. Creates the storage the ChainUsageRollups background job
-- (lib/chain-usage-rollups.ts) writes and /api/v1/chain/usage reads:
--   chain_usage_rollups — one row per chain per period (day/week/month)
--                         per bucket start, recomputed idempotently from
--                         the indexed chain data (migration 199:
--                         chain_blocks + chain_transactions).
--
-- Semantics:
--   active_addresses — distinct from/to addresses with at least one
--                      transaction in the period
--   new_addresses    — addresses whose first-ever appearance in the
--                      indexed data falls inside the period
--   tx_count         — transactions in the period
-- Week buckets follow date_trunc('week') (ISO 8601, Monday start);
-- month buckets start on the first of the month. The rollup is a full
-- recompute upserted on (chain_id, period, period_start), so repeated
-- job runs simply refresh values.
CREATE TABLE IF NOT EXISTS skynet.chain_usage_rollups (
  chain_id         INTEGER NOT NULL,
  period           TEXT NOT NULL CHECK (period IN ('day', 'week', 'month')),
  period_start     DATE NOT NULL,
  active_addresses BIGINT NOT NULL DEFAULT 0,
  new_addresses    BIGINT NOT NULL DEFAULT 0,
  tx_count         BIGINT NOT NULL DEFAULT 0,
  computed_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chain_id, period, period_start)
);

CREATE INDEX IF NOT EXISTS idx_chain_usage_rollups_period
  ON skynet.chain_usage_rollups (period, period_start DESC);

COMMENT ON TABLE skynet.chain_usage_rollups IS 'Daily/weekly/monthly active- and new-address rollups recomputed from indexed chain data by the ChainUsageRollups job, read by /api/v1/chain/usage (#671)';
