-- Migration 187 (up): Token unlock/vesting tracker (Issue #689)
--
-- Registry of token unlock & vesting schedules rendered on the dashboard
-- timeline (/token-unlocks, backed by /api/v1/token-unlocks). Schedules are
-- operator-managed configuration — no code change is needed to track a new
-- allocation. The timeline itself is computed at read time by
-- lib/token-unlocks.ts (TGE + cliff + periodic vest events), so there is no
-- background poller and nothing to keep in sync with the chain.
--
--   token_symbol / label  — what is unlocking, e.g. ('XDC', 'Team allocation').
--   decimals              — token decimals used to interpret the raw amounts
--                           (18 for XDC/ERC-20-style tokens).
--   total_amount          — full allocation size, raw smallest units
--                           (NUMERIC(78,0), same pattern as wei columns).
--   tge_amount            — amount unlocked at start_at (token generation
--                           event); the remainder vests between start_at and
--                           end_at. 0 = pure vesting.
--   start_at / cliff_at / end_at — vesting window. Before cliff_at nothing
--                           beyond the TGE amount is released; at the cliff the
--                           amount accrued since start_at unlocks at once.
--                           NULL cliff = vesting pays out from the first
--                           interval. Amounts accrue linearly over
--                           [start_at, end_at].
--   interval              — payout cadence of the vest events on the
--                           timeline: 'once' (single unlock at end_at),
--                           'monthly' or 'quarterly'.
--   notes                 — free-form operator context (source of the
--                           schedule, links), never interpreted.
--
-- Schedule entries are managed via /api/v1/token-unlocks/schedules. No
-- schedules are pre-seeded: allocation terms are operator/foundation
-- knowledge, not something SkyNet can verify on-chain.
--
-- Idempotent. Rollback: 187_token_vesting_schedules.down.sql

CREATE TABLE IF NOT EXISTS skynet.token_vesting_schedules (
  id            BIGSERIAL PRIMARY KEY,
  token_symbol  VARCHAR(20)  NOT NULL,
  label         VARCHAR(120) NOT NULL,
  chain_id      INT          NOT NULL DEFAULT 50,
  decimals      INT          NOT NULL DEFAULT 18,
  total_amount  NUMERIC(78,0) NOT NULL,
  tge_amount    NUMERIC(78,0) NOT NULL DEFAULT 0,
  start_at      TIMESTAMPTZ  NOT NULL,
  cliff_at      TIMESTAMPTZ,
  end_at        TIMESTAMPTZ  NOT NULL,
  interval      VARCHAR(20)  NOT NULL DEFAULT 'monthly',
  notes         TEXT,
  is_active     BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT token_vesting_schedules_amounts_check
    CHECK (total_amount > 0 AND tge_amount >= 0 AND tge_amount <= total_amount),
  CONSTRAINT token_vesting_schedules_decimals_check
    CHECK (decimals >= 0 AND decimals <= 36),
  CONSTRAINT token_vesting_schedules_window_check
    CHECK (end_at > start_at),
  CONSTRAINT token_vesting_schedules_cliff_check
    CHECK (cliff_at IS NULL OR (cliff_at >= start_at AND cliff_at <= end_at)),
  CONSTRAINT token_vesting_schedules_interval_check
    CHECK (interval IN ('once', 'monthly', 'quarterly'))
);

-- Timeline reads filter on is_active and order by the vesting window.
CREATE INDEX IF NOT EXISTS idx_token_vesting_schedules_active
  ON skynet.token_vesting_schedules (is_active)
  WHERE is_active;

COMMENT ON TABLE skynet.token_vesting_schedules IS 'Issue #689: token unlock/vesting schedules rendered on the dashboard timeline (/token-unlocks)';
