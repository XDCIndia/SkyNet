-- Migration 119 (up): Contract/event-level alerting config (Issue #505)
--
-- Tenderly-style contract watches: each row tells the ContractWatchPoller
-- background job (dashboard/lib/contract-watches.ts) to scan eth_getLogs for
-- one (address, topic0) pair on one chain and fire a 'contract_event' alert
-- through the canonical alert engine (lib/alert-engine.ts) on a match.
--
--   address / topic0          — the eth_getLogs filter (topic0 = keccak256 of
--                               the ABI event signature, e.g. Transfer(...)).
--   event_signature           — optional human-readable signature, kept for
--                               display and audit only.
--   last_checked_block        — resume cursor; the poller scans
--                               (last_checked_block, chain_tip] each cycle.
--   last_error / consecutive_failures — degraded-state marker: the upstream
--                               RPC is known to 502/403, so poll failures are
--                               recorded here instead of crashing the job.
--
-- Idempotent. Rollback: 119_contract_watches.down.sql

CREATE TABLE IF NOT EXISTS skynet.contract_watches (
  id                   BIGSERIAL PRIMARY KEY,
  address              VARCHAR(42)  NOT NULL,
  topic0               VARCHAR(66)  NOT NULL,
  event_signature      VARCHAR(200),
  label                VARCHAR(120) NOT NULL,
  chain_id             INT          NOT NULL DEFAULT 50,
  severity             VARCHAR(20)  NOT NULL DEFAULT 'warning',
  is_active            BOOLEAN      NOT NULL DEFAULT TRUE,
  last_checked_block   BIGINT,
  last_match_at        TIMESTAMPTZ,
  last_error           TEXT,
  consecutive_failures INT          NOT NULL DEFAULT 0,
  created_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT contract_watches_severity_check
    CHECK (severity IN ('critical', 'warning', 'info')),
  CONSTRAINT contract_watches_address_check
    CHECK (address ~ '^0x[0-9a-fA-F]{40}$'),
  CONSTRAINT contract_watches_topic0_check
    CHECK (topic0 ~ '^0x[0-9a-fA-F]{64}$')
);

-- One watch per (chain, address, topic0) — re-POSTing the same watch is a
-- no-op conflict instead of a duplicate poller.
CREATE UNIQUE INDEX IF NOT EXISTS idx_contract_watches_dedup
  ON skynet.contract_watches (chain_id, lower(address), lower(topic0));

CREATE INDEX IF NOT EXISTS idx_contract_watches_active
  ON skynet.contract_watches (is_active)
  WHERE is_active;
