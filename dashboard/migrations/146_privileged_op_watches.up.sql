-- Migration 146 (up): Privileged-operation monitoring for watched ecosystem
-- contracts (Issue #745)
--
-- Complements the generic contract watches from migration 119 (#505): instead
-- of one raw (address, topic0) pair, each row watches one contract for a
-- *class* of privileged operations. The PrivilegedOpsPoller
-- (dashboard/lib/privileged-ops.ts) expands op_type into the standard event
-- topics for that class and scans eth_getLogs over
-- (last_checked_block, chain_tip] each cycle, firing a 'privileged_op' alert
-- through the canonical alert engine (lib/alert-engine.ts) on a match.
--
--   op_type                   — proxy_upgrade | owner_change | admin_change |
--                               signer_change | param_update. The first four
--                               map to standard ABI event sets (EIP-1967,
--                               Ownable/Ownable2Step, AccessControl,
--                               Safe-style multisig) in code.
--   topic0 / event_signature  — optional custom event for this op class;
--                               REQUIRED for param_update, whose events are
--                               contract-specific and cannot be enumerated.
--   last_checked_block        — resume cursor; the poller scans
--                               (last_checked_block, chain_tip] each cycle.
--   last_error / consecutive_failures — degraded-state marker: the upstream
--                               RPC is known to 502/403, so poll failures are
--                               recorded here instead of crashing the job.
--
-- Idempotent. Rollback: 146_privileged_op_watches.down.sql

CREATE TABLE IF NOT EXISTS skynet.privileged_op_watches (
  id                   BIGSERIAL PRIMARY KEY,
  address              VARCHAR(42)  NOT NULL,
  op_type              VARCHAR(30)  NOT NULL,
  topic0               VARCHAR(66),
  event_signature      VARCHAR(200),
  label                VARCHAR(120) NOT NULL,
  chain_id             INT          NOT NULL DEFAULT 50,
  severity             VARCHAR(20)  NOT NULL DEFAULT 'critical',
  is_active            BOOLEAN      NOT NULL DEFAULT TRUE,
  last_checked_block   BIGINT,
  last_match_at        TIMESTAMPTZ,
  last_error           TEXT,
  consecutive_failures INT          NOT NULL DEFAULT 0,
  created_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT privileged_op_watches_op_type_check
    CHECK (op_type IN ('proxy_upgrade', 'owner_change', 'admin_change',
                       'signer_change', 'param_update')),
  CONSTRAINT privileged_op_watches_severity_check
    CHECK (severity IN ('critical', 'warning', 'info')),
  CONSTRAINT privileged_op_watches_address_check
    CHECK (address ~ '^0x[0-9a-fA-F]{40}$'),
  CONSTRAINT privileged_op_watches_topic0_check
    CHECK (topic0 IS NULL OR topic0 ~ '^0x[0-9a-fA-F]{64}$'),
  -- param_update events are contract-specific: a custom topic is mandatory.
  CONSTRAINT privileged_op_watches_param_topic_check
    CHECK (op_type <> 'param_update' OR topic0 IS NOT NULL)
);

-- One watch per (chain, address, op class, custom topic) — re-POSTing the
-- same watch is a no-op conflict instead of a duplicate poller. Custom-topic
-- watches for the same op class coexist via the COALESCE key.
CREATE UNIQUE INDEX IF NOT EXISTS idx_privileged_op_watches_dedup
  ON skynet.privileged_op_watches
  (chain_id, lower(address), op_type, COALESCE(lower(topic0), ''));

CREATE INDEX IF NOT EXISTS idx_privileged_op_watches_active
  ON skynet.privileged_op_watches (is_active)
  WHERE is_active;

-- Pre-seeded watchlist for XDC core contracts (Issue #745): the XDPoS
-- validator/masternode contract on mainnet (50) and Apothem (51). Proxy
-- upgrades, ownership transfers and AccessControl admin changes on this
-- contract directly affect consensus participation, so they page at
-- 'critical'. Operators extend the list via /api/v1/privileged-watches.
INSERT INTO skynet.privileged_op_watches (address, op_type, label, chain_id, severity)
VALUES
  ('0x0000000000000000000000000000000000000088', 'proxy_upgrade', 'XDCValidator (masternode contract)', 50, 'critical'),
  ('0x0000000000000000000000000000000000000088', 'owner_change',  'XDCValidator (masternode contract)', 50, 'critical'),
  ('0x0000000000000000000000000000000000000088', 'admin_change',  'XDCValidator (masternode contract)', 50, 'critical'),
  ('0x0000000000000000000000000000000000000088', 'proxy_upgrade', 'XDCValidator Apothem (masternode contract)', 51, 'critical'),
  ('0x0000000000000000000000000000000000000088', 'owner_change',  'XDCValidator Apothem (masternode contract)', 51, 'critical'),
  ('0x0000000000000000000000000000000000000088', 'admin_change',  'XDCValidator Apothem (masternode contract)', 51, 'critical')
ON CONFLICT DO NOTHING;
