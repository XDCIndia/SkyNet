-- Migration 175 (up): reward payout reconciliation + voter reward
-- distribution audit (Issue #741).
--
-- skynet.reward_payout_audits stores one voter-distribution audit run per
-- (masternode, epoch). XDPoS splits each masternode's epoch reward between
-- the node owner and its voters (REWARD_VOTER_SHARE_PCT, default 90%); an
-- audit compares the exact expected per-voter distribution (proportional to
-- stake) against the payouts actually delivered and records the outcome:
--
--   matched    — every voter paid within tolerance, no unexpected payouts
--   mismatch   — at least one voter underpaid/overpaid beyond tolerance
--   incomplete — at least one expected payout missing, or a payout to an
--                address with no stake record
--
-- Aggregate counters are materialized as columns for cheap fleet-level
-- queries; the per-voter findings live in the JSONB `findings` column so the
-- full audit trail is preserved without a child table. The (address, epoch)
-- unique key makes re-audits idempotent (latest run wins).

CREATE TABLE IF NOT EXISTS skynet.reward_payout_audits (
  id                 BIGSERIAL PRIMARY KEY,
  address            TEXT NOT NULL,              -- 0x-prefixed lowercase masternode coinbase address
  epoch              INTEGER NOT NULL,
  checkpoint_block   BIGINT NOT NULL,            -- epoch * 900
  epoch_reward_wei   NUMERIC(78,0) NOT NULL,     -- total epoch reward the split is derived from
  voter_pool_wei     NUMERIC(78,0) NOT NULL,     -- floor(epoch_reward * voter_share_pct / 100)
  owner_share_wei    NUMERIC(78,0) NOT NULL,     -- epoch_reward - voter_pool
  voters_audited     INTEGER NOT NULL DEFAULT 0,
  matched_count      INTEGER NOT NULL DEFAULT 0,
  underpaid_count    INTEGER NOT NULL DEFAULT 0,
  overpaid_count     INTEGER NOT NULL DEFAULT 0,
  missing_count      INTEGER NOT NULL DEFAULT 0,
  unexpected_count   INTEGER NOT NULL DEFAULT 0,
  total_expected_wei NUMERIC(78,0) NOT NULL,     -- sum of expected voter shares (== voter_pool_wei)
  total_actual_wei   NUMERIC(78,0) NOT NULL,     -- sum of observed voter payouts
  discrepancy_wei    NUMERIC(78,0) NOT NULL DEFAULT 0, -- sum of |delta| over mismatched voters
  status             TEXT NOT NULL
                     CHECK (status IN ('matched', 'mismatch', 'incomplete')),
  findings           JSONB NOT NULL DEFAULT '[]'::jsonb, -- per-voter audit findings
  audited_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT reward_payout_audits_unique UNIQUE (address, epoch)
);

CREATE INDEX IF NOT EXISTS idx_reward_payout_audits_address_epoch
  ON skynet.reward_payout_audits (address, epoch DESC);
CREATE INDEX IF NOT EXISTS idx_reward_payout_audits_status
  ON skynet.reward_payout_audits (status)
  WHERE status <> 'matched';
CREATE INDEX IF NOT EXISTS idx_reward_payout_audits_audited_at
  ON skynet.reward_payout_audits (audited_at DESC);

COMMENT ON TABLE skynet.reward_payout_audits IS 'Voter reward distribution audit runs per (masternode, epoch) (#741); one row per audit with per-voter findings as JSONB';
