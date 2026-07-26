-- Migration 163 (up): Treasury watch + multisig config-drift monitor for
-- foundation/ecosystem wallets (Issue #758)
--
-- Registry of labeled foundation/ecosystem wallets (Safes and plain EOAs).
-- The TreasuryWatchPoller (dashboard/lib/treasury-watch.ts) polls each active
-- wallet every 60 s:
--   * eth_getBalance → balance tracking; a drop above outflow_threshold_wei
--     fires a 'treasury_outflow' alert (amount, destination when attributable,
--     wallet label) through the canonical alert engine (lib/alert-engine.ts).
--   * Safe config snapshot via eth_call getOwners()/getThreshold()/
--     getModulesPaginated()/getGuard() → owner-set, threshold, module or
--     guard changes fire a 'treasury_config_drift' alert describing old vs
--     new config. The latest snapshot is stored on the row so the treasury
--     panel (/api/v1/treasury) can render current config without RPC calls.
--
--   wallet_type           — 'safe' (full config-drift monitoring) or 'eoa'
--                           (balance/outflow tracking only).
--   outflow_threshold_wei — drop between polls at/above which an outflow
--                           alert fires. 0 disables outflow alerting.
--   owners/threshold/modules/guard — latest observed Safe config snapshot;
--                           NULL until the first successful poll (baseline —
--                           no alert fires on first observation).
--   last_checked_block    — resume cursor used to attribute outflows to a
--                           destination by scanning (cursor, chain_tip] for
--                           direct transfers from the wallet.
--   last_error / consecutive_failures — degraded-state marker: the upstream
--                           RPC is known to 502/403, so poll failures are
--                           recorded here instead of crashing the job.
--
-- Watchlist entries are managed via /api/v1/treasury/wallets — no code
-- change is needed to watch a new wallet. No wallets are pre-seeded: there
-- is no verified on-chain registry of foundation Safes to ship.
--
-- Idempotent. Rollback: 163_treasury_wallets.down.sql

CREATE TABLE IF NOT EXISTS skynet.treasury_wallets (
  id                     BIGSERIAL PRIMARY KEY,
  address                VARCHAR(42)  NOT NULL,
  label                  VARCHAR(120) NOT NULL,
  chain_id               INT          NOT NULL DEFAULT 50,
  wallet_type            VARCHAR(10)  NOT NULL DEFAULT 'safe',
  outflow_threshold_wei  NUMERIC(78,0) NOT NULL DEFAULT 0,
  severity               VARCHAR(20)  NOT NULL DEFAULT 'critical',
  is_active              BOOLEAN      NOT NULL DEFAULT TRUE,
  last_balance_wei       NUMERIC(78,0),
  last_balance_at        TIMESTAMPTZ,
  owners                 JSONB,
  threshold              INT,
  modules                JSONB,
  guard                  VARCHAR(42),
  last_config_change_at  TIMESTAMPTZ,
  last_checked_block     BIGINT,
  last_error             TEXT,
  consecutive_failures   INT          NOT NULL DEFAULT 0,
  created_at             TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT treasury_wallets_address_check
    CHECK (address ~ '^0x[0-9a-fA-F]{40}$'),
  CONSTRAINT treasury_wallets_wallet_type_check
    CHECK (wallet_type IN ('safe', 'eoa')),
  CONSTRAINT treasury_wallets_severity_check
    CHECK (severity IN ('critical', 'warning', 'info')),
  CONSTRAINT treasury_wallets_outflow_threshold_check
    CHECK (outflow_threshold_wei >= 0),
  CONSTRAINT treasury_wallets_threshold_check
    CHECK (threshold IS NULL OR threshold >= 0),
  CONSTRAINT treasury_wallets_guard_check
    CHECK (guard IS NULL OR guard ~ '^0x[0-9a-fA-F]{40}$')
);

-- One watch per (chain, address) — re-POSTing the same wallet is a no-op
-- conflict instead of a duplicate poller.
CREATE UNIQUE INDEX IF NOT EXISTS idx_treasury_wallets_dedup
  ON skynet.treasury_wallets (chain_id, lower(address));

CREATE INDEX IF NOT EXISTS idx_treasury_wallets_active
  ON skynet.treasury_wallets (is_active)
  WHERE is_active;
