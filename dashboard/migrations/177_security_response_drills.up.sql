-- Migration 177 (up): Security-response drill mode — dry-run relayer actions
-- on a fork/testnet before executing on mainnet (Issue #742)
--
-- Registry of rehearsed security-response actions (pause/unpause a bridge,
-- blacklist/unblacklist an address, grant/revoke a role) that the ops
-- relayer would eventually send to mainnet. Each drill records the exact
-- call the live action would make (target contract, relayer actor, encoded
-- action params) plus the rehearsal target:
--
--   rehearsal_rpc_url — explicit fork RPC (e.g. anvil/hardhat fork of
--                       mainnet). NULL rehearses against the Apothem testnet
--                       endpoint (XDC_APOTHEM_RPC_URL, chain 51).
--   chain_id          — the chain the LIVE action would target (default 50).
--                       Used by the safety guard: a drill may never run when
--                       its resolved rehearsal URL equals the configured main
--                       RPC for chain_id (see lib/security-drills.ts).
--
-- runSecurityDrill() (dashboard/lib/security-drills.ts) executes the call
-- via eth_call from the actor address against the rehearsal endpoint — no
-- transaction is sent and no state changes — then estimates gas and records
-- the outcome for audit:
--
--   status        — pending | passed | reverted | failed (RPC unreachable).
--   revert_reason — decoded Error(string) when the simulation reverted.
--   gas_estimate / block_number — rehearsal context for the live decision.
--   executed_at / executed_by / run_count — audit trail; a drill may be
--                   re-run any number of times (rehearsal is cheap, live is
--                   not), every run overwrites the outcome columns and bumps
--                   run_count.
--
-- Drills are managed via /api/v1/security-drills and executed via
-- /api/v1/security-drills/[id]/run — no code change is needed to rehearse a
-- new response action. Nothing is pre-seeded: drills encode
-- deployment-specific contract addresses.
--
-- Idempotent. Rollback: 177_security_response_drills.down.sql

CREATE TABLE IF NOT EXISTS skynet.security_response_drills (
  id                 BIGSERIAL PRIMARY KEY,
  name               VARCHAR(120) NOT NULL,
  action             VARCHAR(20)  NOT NULL,
  chain_id           INT          NOT NULL DEFAULT 50,
  target_address     VARCHAR(42)  NOT NULL,
  actor_address      VARCHAR(42)  NOT NULL,
  param_address      VARCHAR(42),
  param_role         VARCHAR(66),
  rehearsal_rpc_url  TEXT,
  notes              TEXT,
  status             VARCHAR(16)  NOT NULL DEFAULT 'pending',
  revert_reason      TEXT,
  gas_estimate       BIGINT,
  block_number       BIGINT,
  executed_at        TIMESTAMPTZ,
  executed_by        VARCHAR(120),
  last_error         TEXT,
  run_count          INT          NOT NULL DEFAULT 0,
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT security_response_drills_action_check
    CHECK (action IN ('pause', 'unpause', 'blacklist', 'unblacklist', 'grant_role', 'revoke_role')),
  CONSTRAINT security_response_drills_chain_check
    CHECK (chain_id >= 1),
  CONSTRAINT security_response_drills_target_check
    CHECK (target_address ~ '^0x[0-9a-fA-F]{40}$'),
  CONSTRAINT security_response_drills_actor_check
    CHECK (actor_address ~ '^0x[0-9a-fA-F]{40}$'),
  CONSTRAINT security_response_drills_param_address_check
    CHECK (param_address IS NULL OR param_address ~ '^0x[0-9a-fA-F]{40}$'),
  CONSTRAINT security_response_drills_param_role_check
    CHECK (param_role IS NULL OR param_role ~ '^0x[0-9a-fA-F]{64}$'),
  CONSTRAINT security_response_drills_status_check
    CHECK (status IN ('pending', 'passed', 'reverted', 'failed'))
);

-- The run route looks drills up by primary key; the panel lists newest first.
CREATE INDEX IF NOT EXISTS idx_security_response_drills_status
  ON skynet.security_response_drills (status);
