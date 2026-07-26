-- Migration 151 (up): reward ledger extensions (Epic #477).
--
-- 1. reward_ledger.expected_wei — the epoch's expected reward for the
--    address, computed at sync time as the uniform-share expectation (the
--    truncated mean of ALL masternode rewards in that epoch's
--    XDPoS_getRewardByHash result). NULL when the epoch's reward map was
--    unavailable. Enables expected-vs-actual comparison directly on the
--    ledger and in CSV/PDF/tax exports.
--
-- 2. skynet.reward_shortfalls — one row per (address, epoch) where the
--    actual reward fell short of the expectation by more than the
--    configured threshold (REWARD_SHORTFALL_THRESHOLD_PCT, default 25%).
--    Doubles as a node-health signal: each shortfall fires a
--    'reward_shortfall' alert through the canonical alert engine
--    (alert_id links back when the alert insert succeeded). The
--    (address, epoch) unique key makes re-syncs idempotent.

ALTER TABLE skynet.reward_ledger
  ADD COLUMN IF NOT EXISTS expected_wei NUMERIC(78,0);

CREATE TABLE IF NOT EXISTS skynet.reward_shortfalls (
  id               BIGSERIAL PRIMARY KEY,
  address          TEXT NOT NULL,             -- 0x-prefixed lowercase coinbase address
  epoch            INTEGER NOT NULL,
  checkpoint_block BIGINT NOT NULL,           -- epoch * 900
  expected_wei     NUMERIC(78,0) NOT NULL,
  actual_wei       NUMERIC(78,0) NOT NULL DEFAULT 0,
  shortfall_pct    NUMERIC(7,2) NOT NULL,     -- 0-100, 2 decimals
  alert_id         BIGINT,                    -- skynet.alerts.id when fired
  detected_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT reward_shortfalls_unique UNIQUE (address, epoch)
);

CREATE INDEX IF NOT EXISTS idx_reward_shortfalls_address_epoch
  ON skynet.reward_shortfalls (address, epoch DESC);
CREATE INDEX IF NOT EXISTS idx_reward_shortfalls_detected_at
  ON skynet.reward_shortfalls (detected_at DESC);
