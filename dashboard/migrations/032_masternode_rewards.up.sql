-- Economic Health Layer: on-chain reward tracking for masternodes
-- Rewards on XDC are paid to the validator coinbase as block rewards, so
-- realized rewards are derived from periodic eth_getBalance samples.

CREATE TABLE IF NOT EXISTS skynet.masternode_rewards (
  id BIGSERIAL PRIMARY KEY,
  address VARCHAR(42) NOT NULL,
  epoch INT,
  block_number BIGINT,
  balance_xdc NUMERIC(30,6) NOT NULL,
  reward_xdc NUMERIC(30,6),          -- balance delta vs previous sample (may be negative on spend)
  blocks_produced INT,
  blocks_missed INT,
  reward_per_block NUMERIC(20,8),
  sampled_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mn_rewards_addr_time
  ON skynet.masternode_rewards(address, sampled_at DESC);
CREATE INDEX IF NOT EXISTS idx_mn_rewards_epoch
  ON skynet.masternode_rewards(epoch);
