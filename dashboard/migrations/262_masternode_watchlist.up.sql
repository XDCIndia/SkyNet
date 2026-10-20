-- Migration 262 (up): per-operator masternode address watchlist (#1159).
-- Works without a registered node: the address is all that is needed.
CREATE TABLE IF NOT EXISTS skynet.watchlist (
  id                  bigserial   PRIMARY KEY,
  operator_id         bigint      NOT NULL REFERENCES skynet.operators(id) ON DELETE CASCADE,
  address             text        NOT NULL CHECK (address ~ '^0x[0-9a-f]{40}$'),
  on_penalty          boolean     NOT NULL DEFAULT true,
  on_resign           boolean     NOT NULL DEFAULT true,
  on_reward_shortfall boolean     NOT NULL DEFAULT true,
  on_missed_seal      boolean     NOT NULL DEFAULT true,
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (operator_id, address)
);
CREATE INDEX IF NOT EXISTS idx_watchlist_address ON skynet.watchlist (address);
