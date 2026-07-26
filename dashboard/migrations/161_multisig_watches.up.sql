-- Migration 161 (up): Stale-approval and signer-liveness monitoring for
-- watched multisigs (Issue #760)
--
-- Complements the privileged-op signer_change watches from migration 146
-- (#745), which page on Safe owner/threshold *config* changes. This migration
-- tracks the Safe's *operational* state instead: the MultisigWatchPoller
-- (dashboard/lib/multisig-liveness.ts) scans each watched Safe for
-- ApproveHash / ExecutionSuccess / ExecutionFailure events over
-- (last_checked_block, chain_tip] each cycle, keeps one row per observed
-- queued transaction in multisig_queued_txs and one row per owner (from
-- getOwners()) in multisig_signers, then fires 'multisig_stale_tx' /
-- 'signer_inactive' alerts through the canonical alert engine
-- (lib/alert-engine.ts) when a queued tx sits unexecuted past
-- stale_after_seconds or a signer shows no on-chain activity past
-- signer_inactive_after_seconds.
--
--   multisig_watches
--     stale_after_seconds           — queued tx older than this without an
--                                     execution ⇒ 'multisig_stale_tx' alert
--                                     (default 72 h).
--     signer_inactive_after_seconds — signer with no ApproveHash/execution
--                                     activity for this long ⇒
--                                     'signer_inactive' alert (default 30 d).
--     last_checked_block            — resume cursor, same semantics as
--                                     privileged_op_watches.
--     last_error / consecutive_failures — degraded-state marker: the upstream
--                                     RPC is known to 502/403, so poll failures
--                                     are recorded here instead of crashing
--                                     the job.
--
--   multisig_queued_txs — one row per Safe tx hash seen via ApproveHash (or
--     first observed at its execution). executed_at NULL = still queued;
--     stale_alerted_at dedups the one-shot stale alert per hash.
--
--   multisig_signers — one row per current/historical owner discovered via
--     getOwners(). last_active_at is bumped by ApproveHash and execution
--     activity; inactive_alerted_at dedups the liveness alert and is cleared
--     when the signer acts again.
--
-- Idempotent. Rollback: 161_multisig_watches.down.sql

CREATE TABLE IF NOT EXISTS skynet.multisig_watches (
  id                            BIGSERIAL PRIMARY KEY,
  safe_address                  VARCHAR(42)  NOT NULL,
  label                         VARCHAR(120) NOT NULL,
  chain_id                      INT          NOT NULL DEFAULT 50,
  stale_after_seconds           INT          NOT NULL DEFAULT 259200,
  signer_inactive_after_seconds INT          NOT NULL DEFAULT 2592000,
  severity                      VARCHAR(20)  NOT NULL DEFAULT 'warning',
  is_active                     BOOLEAN      NOT NULL DEFAULT TRUE,
  last_checked_block            BIGINT,
  last_error                    TEXT,
  consecutive_failures          INT          NOT NULL DEFAULT 0,
  created_at                    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at                    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT multisig_watches_address_check
    CHECK (safe_address ~ '^0x[0-9a-fA-F]{40}$'),
  CONSTRAINT multisig_watches_severity_check
    CHECK (severity IN ('critical', 'warning', 'info')),
  -- Sub-hourly staleness thresholds page on routine Safe operations.
  CONSTRAINT multisig_watches_stale_after_check
    CHECK (stale_after_seconds >= 3600),
  CONSTRAINT multisig_watches_signer_inactive_check
    CHECK (signer_inactive_after_seconds >= 86400)
);

-- One watch per (chain, Safe) — re-POSTing the same Safe is a no-op conflict
-- instead of a duplicate poller.
CREATE UNIQUE INDEX IF NOT EXISTS idx_multisig_watches_dedup
  ON skynet.multisig_watches (chain_id, lower(safe_address));

CREATE INDEX IF NOT EXISTS idx_multisig_watches_active
  ON skynet.multisig_watches (is_active)
  WHERE is_active;

CREATE TABLE IF NOT EXISTS skynet.multisig_queued_txs (
  id               BIGSERIAL PRIMARY KEY,
  watch_id         BIGINT       NOT NULL
    REFERENCES skynet.multisig_watches(id) ON DELETE CASCADE,
  safe_tx_hash     VARCHAR(66)  NOT NULL,
  first_seen_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  last_approval_at TIMESTAMPTZ,
  executed_at      TIMESTAMPTZ,
  stale_alerted_at TIMESTAMPTZ,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT multisig_queued_txs_hash_check
    CHECK (safe_tx_hash ~ '^0x[0-9a-fA-F]{64}$')
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_multisig_queued_txs_dedup
  ON skynet.multisig_queued_txs (watch_id, lower(safe_tx_hash));

-- The staleness sweep only ever reads the open queue.
CREATE INDEX IF NOT EXISTS idx_multisig_queued_txs_open
  ON skynet.multisig_queued_txs (watch_id, first_seen_at)
  WHERE executed_at IS NULL;

CREATE TABLE IF NOT EXISTS skynet.multisig_signers (
  id                  BIGSERIAL PRIMARY KEY,
  watch_id            BIGINT       NOT NULL
    REFERENCES skynet.multisig_watches(id) ON DELETE CASCADE,
  signer_address      VARCHAR(42)  NOT NULL,
  first_seen_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  last_active_at      TIMESTAMPTZ,
  inactive_alerted_at TIMESTAMPTZ,
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT multisig_signers_address_check
    CHECK (signer_address ~ '^0x[0-9a-fA-F]{40}$')
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_multisig_signers_dedup
  ON skynet.multisig_signers (watch_id, lower(signer_address));
