-- #1192 G3: per-block EIP-7928 block access list presence for chains with an
-- Amsterdam fork block. has_bal = the header carried a non-empty blockAccessListHash.
-- Pre-fork blocks are stored too (has_bal false) so the strip can show them as "pre-fork";
-- the reader decides fork state from lib/network-upgrades.ts, never from this flag alone.
CREATE TABLE IF NOT EXISTS skynet.block_bal_presence (
  chain_id     INTEGER     NOT NULL,
  block_number BIGINT      NOT NULL,
  has_bal      BOOLEAN     NOT NULL,
  bal_hash     TEXT,
  observed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chain_id, block_number)
);
