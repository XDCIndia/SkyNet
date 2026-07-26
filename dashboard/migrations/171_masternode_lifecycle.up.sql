-- Migration 171 (up): masternode lifecycle tracker — resignation/unbonding
-- countdown (Issue #743).
--
-- skynet.masternode_lifecycle tracks one resignation/unbonding cycle per
-- masternode candidate address. When an operator resigns a masternode, the
-- staked funds enter the XDC 30-day unlock window; this table records when
-- the resignation happened, when the window ends (unlock_at), and the
-- lifecycle status:
--
--   unbonding    — resignation recorded, unlock window still running
--   withdrawable — unlock window complete, funds can be withdrawn
--   withdrawn    — operator confirmed the withdrawal
--   cancelled    — resignation was reverted (re-registered before unlock)
--
-- One row per address (UNIQUE(address)): re-resigning after a withdrawal
-- starts a fresh cycle by overwriting the row. unlock_at is stored (not
-- derived) so historical rows stay correct if the unbonding period is
-- reconfigured. operator_slug mirrors the operator registry (migration 160)
-- at recording time; it is a plain TEXT column (no FK) so lifecycle tracking
-- keeps working for unattributed masternodes and when migration 160 is
-- absent.

CREATE TABLE IF NOT EXISTS skynet.masternode_lifecycle (
  id            BIGSERIAL PRIMARY KEY,
  address       TEXT NOT NULL UNIQUE,         -- 0x-prefixed lowercase candidate (coinbase) address
  owner         TEXT,                         -- candidate owner / registration address
  operator_slug TEXT,                         -- operator registry slug (migration 160), when attributed
  stake_wei     NUMERIC(78,0),                -- stake in flight at resignation (wei does not fit BIGINT)
  resigned_at   TIMESTAMPTZ NOT NULL,
  unlock_at     TIMESTAMPTZ NOT NULL,         -- resigned_at + unbonding period (30 days default)
  status        TEXT NOT NULL DEFAULT 'unbonding'
                CHECK (status IN ('unbonding', 'withdrawable', 'withdrawn', 'cancelled')),
  withdrawn_at  TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_masternode_lifecycle_status_unlock
  ON skynet.masternode_lifecycle (status, unlock_at);
CREATE INDEX IF NOT EXISTS idx_masternode_lifecycle_operator
  ON skynet.masternode_lifecycle (operator_slug)
  WHERE operator_slug IS NOT NULL;

COMMENT ON TABLE skynet.masternode_lifecycle IS 'Resignation/unbonding countdown per masternode (#743); one row per address, unlock_at = resigned_at + 30d unbonding window';
