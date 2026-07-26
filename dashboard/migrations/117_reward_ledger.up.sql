-- Migration 117 (up): operator reward ledger (Epic #477).
--
-- Per-masternode reward accounting at epoch granularity (XDPoS epoch = 900
-- blocks). Rewards are observed from chain data (XDPoS_getRewardByHash at
-- each epoch checkpoint block) and appended here so operators get a durable
-- ledger that survives RPC outages and powers CSV / tax exports.
--
-- reward_wei is NUMERIC(78,0) because wei amounts do not fit in BIGINT.
-- The (address, epoch) unique key makes re-syncs idempotent.

CREATE TABLE IF NOT EXISTS skynet.reward_ledger (
  id               BIGSERIAL PRIMARY KEY,
  address          TEXT NOT NULL,             -- 0x-prefixed lowercase coinbase address
  epoch            INTEGER NOT NULL,
  checkpoint_block BIGINT NOT NULL,           -- epoch * 900
  reward_wei       NUMERIC(78,0) NOT NULL DEFAULT 0,
  source           TEXT NOT NULL DEFAULT 'chain' CHECK (source IN ('chain', 'estimated')),
  recorded_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT reward_ledger_unique UNIQUE (address, epoch)
);

CREATE INDEX IF NOT EXISTS idx_reward_ledger_address_epoch
  ON skynet.reward_ledger (address, epoch DESC);
CREATE INDEX IF NOT EXISTS idx_reward_ledger_epoch
  ON skynet.reward_ledger (epoch DESC);
CREATE INDEX IF NOT EXISTS idx_reward_ledger_recorded_at
  ON skynet.reward_ledger (recorded_at DESC);
