-- Migration 144 (up): Cross-chain bridge invariant monitoring (Issue #747)
--
-- Each row in skynet.bridge_watches describes one lock/mint bridge pair: a
-- vault contract holding locked collateral on the source chain and the
-- wrapped-token contract on the destination chain. The BridgeInvariantPoller
-- background job (dashboard/lib/bridge-invariants.ts) eth_calls both sides
-- every cycle and compares minted supply against locked collateral:
--
--   lock_address + lock_calldata   — view call returning the total locked
--                                    collateral as uint256 (e.g. totalLocked()).
--   mint_address + mint_calldata   — view call returning the minted
--                                    representation as uint256 (default:
--                                    ERC-20 totalSupply(), selector 0x18160ddd).
--   tolerance_pct                  — tolerated deviation band around parity
--                                    (ratio = minted / locked). A breach is
--                                    |ratio - 1| > tolerance_pct / 100, or any
--                                    minted supply with zero locked collateral.
--
-- On a breach the poller fires a 'bridge_invariant' alert through the
-- canonical alert engine (lib/alert-engine.ts); the alert auto-resolves when
-- the ratio returns inside the band. Per-bridge parity ratios are also
-- exported as the skynet_bridge_parity_ratio Prometheus gauge.
--
--   last_locked / last_minted / last_ratio — latest observed sample, kept for
--                               dashboard rendering and audit.
--   last_error / consecutive_failures — degraded-state marker: the upstream
--                               RPC is known to 502/403, so poll failures are
--                               recorded here instead of crashing the job.
--
-- Idempotent. Rollback: 144_bridge_invariants.down.sql

CREATE TABLE IF NOT EXISTS skynet.bridge_watches (
  id                   BIGSERIAL PRIMARY KEY,
  label                VARCHAR(120) NOT NULL,
  asset                VARCHAR(40)  NOT NULL,
  lock_chain_id        INT          NOT NULL DEFAULT 50,
  lock_address         VARCHAR(42)  NOT NULL,
  lock_calldata        VARCHAR(10)  NOT NULL,
  mint_chain_id        INT          NOT NULL DEFAULT 50,
  mint_address         VARCHAR(42)  NOT NULL,
  mint_calldata        VARCHAR(10)  NOT NULL DEFAULT '0x18160ddd',
  tolerance_pct        NUMERIC(7,4) NOT NULL DEFAULT 0,
  severity             VARCHAR(20)  NOT NULL DEFAULT 'critical',
  is_active            BOOLEAN      NOT NULL DEFAULT TRUE,
  last_locked          NUMERIC(78,0),
  last_minted          NUMERIC(78,0),
  last_ratio           DOUBLE PRECISION,
  last_checked_at      TIMESTAMPTZ,
  last_error           TEXT,
  consecutive_failures INT          NOT NULL DEFAULT 0,
  created_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT bridge_watches_severity_check
    CHECK (severity IN ('critical', 'warning', 'info')),
  CONSTRAINT bridge_watches_lock_address_check
    CHECK (lock_address ~ '^0x[0-9a-fA-F]{40}$'),
  CONSTRAINT bridge_watches_mint_address_check
    CHECK (mint_address ~ '^0x[0-9a-fA-F]{40}$'),
  CONSTRAINT bridge_watches_lock_calldata_check
    CHECK (lock_calldata ~ '^0x[0-9a-fA-F]{8}$'),
  CONSTRAINT bridge_watches_mint_calldata_check
    CHECK (mint_calldata ~ '^0x[0-9a-fA-F]{8}$'),
  CONSTRAINT bridge_watches_tolerance_check
    CHECK (tolerance_pct >= 0 AND tolerance_pct <= 100)
);

-- One watch per (lock chain+address, mint chain+address) — re-POSTing the
-- same pair is a no-op conflict instead of a duplicate poller.
CREATE UNIQUE INDEX IF NOT EXISTS idx_bridge_watches_dedup
  ON skynet.bridge_watches
  (lock_chain_id, lower(lock_address), mint_chain_id, lower(mint_address));

CREATE INDEX IF NOT EXISTS idx_bridge_watches_active
  ON skynet.bridge_watches (is_active)
  WHERE is_active;
