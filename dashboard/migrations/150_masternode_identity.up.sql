-- Migration 150 (up): masternode identity registry + stake-change history
-- (Issue #698).
--
-- skynet.masternode_identities stores operator-registered identity metadata
-- (moniker, avatar, website, contact) keyed by the masternode coinbase
-- address (0x-prefixed lowercase). `verified` marks a contact confirmed by a
-- master API key holder; self-service registration always lands unverified.
--
-- skynet.masternode_stake_history records one per-epoch snapshot of the
-- self/delegated stake split so the dashboard can render stake-change
-- history. Stakes are stored in XDC (NUMERIC(30,2)), matching the
-- masternode_snapshots.stake_xdc convention. The (address, epoch) unique key
-- makes re-recordings idempotent.

CREATE TABLE IF NOT EXISTS skynet.masternode_identities (
  address     TEXT PRIMARY KEY,              -- 0x-prefixed lowercase coinbase address
  moniker     TEXT NOT NULL,
  avatar_url  TEXT,
  website     TEXT,
  contact     TEXT,
  verified    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_masternode_identities_moniker
  ON skynet.masternode_identities (moniker);

CREATE TABLE IF NOT EXISTS skynet.masternode_stake_history (
  id                   BIGSERIAL PRIMARY KEY,
  address              TEXT NOT NULL,        -- 0x-prefixed lowercase coinbase address
  epoch                INTEGER NOT NULL,
  total_stake_xdc      NUMERIC(30,2) NOT NULL DEFAULT 0,
  self_stake_xdc       NUMERIC(30,2) NOT NULL DEFAULT 0,
  delegated_stake_xdc  NUMERIC(30,2) NOT NULL DEFAULT 0,
  voter_count          INTEGER NOT NULL DEFAULT 0,
  recorded_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT masternode_stake_history_unique UNIQUE (address, epoch)
);

CREATE INDEX IF NOT EXISTS idx_masternode_stake_history_address_epoch
  ON skynet.masternode_stake_history (address, epoch DESC);
CREATE INDEX IF NOT EXISTS idx_masternode_stake_history_epoch
  ON skynet.masternode_stake_history (epoch DESC);

COMMENT ON TABLE skynet.masternode_identities IS 'Operator-registered masternode identity metadata (#698); verified=true only via master API key';
COMMENT ON TABLE skynet.masternode_stake_history IS 'Per-epoch self/delegated stake snapshots per masternode (#698); UNIQUE(address, epoch) makes recordings idempotent';
