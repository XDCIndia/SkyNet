-- Migration 179 (up): Alert-triggered on-chain response actions — relayer
-- workflows that execute a security-response action when an alert fires
-- (Issue #707)
--
-- Builds on the #742 drill catalogue (lib/security-drills.ts): a workflow
-- binds an alert trigger (rule types + minimum severity) to one encoded
-- response action (pause/unpause/blacklist/unblacklist/grant_role/
-- revoke_role) against a target contract. When the alert engine fires a
-- matching alert, tryTriggerRelayerWorkflows() (lib/relayer-workflows.ts)
-- executes every matching enabled workflow:
--
--   mode 'dry_run' (default) — the exact call is simulated via eth_call FROM
--     actor_address against the chain's configured RPC. Nothing is sent
--     on-chain; the outcome ('simulated' | 'reverted' | 'failed') is recorded
--     so operators can see what the live action would do.
--   mode 'live' — the encoded call is dispatched to the workflow's relayer
--     service (relayer_url) as an HMAC-SHA256-signed JSON request
--     (RELAYER_SIGNING_SECRET). The relayer signs and submits the
--     transaction; the dashboard NEVER holds private keys.
--
-- Safety posture:
--   - Workflows are created disabled (enabled = FALSE) and in dry_run mode:
--     both flips are deliberate operator actions via the API.
--   - cooldown_minutes rate-limits automatic triggers per workflow
--     (last_triggered_at); manual triggers via
--     /api/v1/relayer-workflows/[id]/trigger bypass the cooldown.
--   - Live dispatch fails closed when RELAYER_SIGNING_SECRET is unset.
--
-- skynet.relayer_workflow_executions is the audit trail: one row per
-- execution with the exact calldata snapshot, outcome, relayer response and
-- tx hash (when the relayer returns one).
--
-- Idempotent. Rollback: 179_relayer_workflows.down.sql

CREATE TABLE IF NOT EXISTS skynet.relayer_workflows (
  id                 BIGSERIAL PRIMARY KEY,
  name               VARCHAR(120) NOT NULL,
  enabled            BOOLEAN      NOT NULL DEFAULT FALSE,
  -- Empty array = trigger on every alert rule type.
  trigger_rule_types TEXT[]       NOT NULL DEFAULT '{}',
  min_severity       VARCHAR(10)  NOT NULL DEFAULT 'critical',
  action             VARCHAR(20)  NOT NULL,
  chain_id           INT          NOT NULL DEFAULT 50,
  target_address     VARCHAR(42)  NOT NULL,
  actor_address      VARCHAR(42)  NOT NULL,
  param_address      VARCHAR(42),
  param_role         VARCHAR(66),
  mode               VARCHAR(10)  NOT NULL DEFAULT 'dry_run',
  relayer_url        TEXT,
  cooldown_minutes   INT          NOT NULL DEFAULT 60,
  notes              TEXT,
  last_triggered_at  TIMESTAMPTZ,
  trigger_count      INT          NOT NULL DEFAULT 0,
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT relayer_workflows_min_severity_check
    CHECK (min_severity IN ('info', 'warning', 'critical')),
  CONSTRAINT relayer_workflows_action_check
    CHECK (action IN ('pause', 'unpause', 'blacklist', 'unblacklist', 'grant_role', 'revoke_role')),
  CONSTRAINT relayer_workflows_chain_check
    CHECK (chain_id >= 1),
  CONSTRAINT relayer_workflows_target_check
    CHECK (target_address ~ '^0x[0-9a-fA-F]{40}$'),
  CONSTRAINT relayer_workflows_actor_check
    CHECK (actor_address ~ '^0x[0-9a-fA-F]{40}$'),
  CONSTRAINT relayer_workflows_param_address_check
    CHECK (param_address IS NULL OR param_address ~ '^0x[0-9a-fA-F]{40}$'),
  CONSTRAINT relayer_workflows_param_role_check
    CHECK (param_role IS NULL OR param_role ~ '^0x[0-9a-fA-F]{64}$'),
  CONSTRAINT relayer_workflows_mode_check
    CHECK (mode IN ('dry_run', 'live')),
  CONSTRAINT relayer_workflows_live_needs_relayer_check
    CHECK (mode = 'dry_run' OR relayer_url IS NOT NULL),
  CONSTRAINT relayer_workflows_cooldown_check
    CHECK (cooldown_minutes >= 0)
);

CREATE TABLE IF NOT EXISTS skynet.relayer_workflow_executions (
  id               BIGSERIAL PRIMARY KEY,
  workflow_id      BIGINT      NOT NULL REFERENCES skynet.relayer_workflows (id) ON DELETE CASCADE,
  alert_id         BIGINT,
  trigger_source   VARCHAR(10) NOT NULL DEFAULT 'alert',
  action           VARCHAR(20) NOT NULL,
  chain_id         INT         NOT NULL,
  target_address   VARCHAR(42) NOT NULL,
  calldata         TEXT        NOT NULL,
  mode             VARCHAR(10) NOT NULL,
  status           VARCHAR(12) NOT NULL DEFAULT 'pending',
  tx_hash          VARCHAR(66),
  revert_reason    TEXT,
  relayer_response TEXT,
  error            TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at     TIMESTAMPTZ,
  CONSTRAINT relayer_workflow_executions_source_check
    CHECK (trigger_source IN ('alert', 'manual')),
  CONSTRAINT relayer_workflow_executions_status_check
    CHECK (status IN ('pending', 'simulated', 'reverted', 'dispatched', 'failed'))
);

-- The trigger path lists enabled workflows; the panel lists newest first and
-- an execution history per workflow.
CREATE INDEX IF NOT EXISTS idx_relayer_workflows_enabled
  ON skynet.relayer_workflows (enabled) WHERE enabled;
CREATE INDEX IF NOT EXISTS idx_relayer_workflow_executions_workflow
  ON skynet.relayer_workflow_executions (workflow_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_relayer_workflow_executions_alert
  ON skynet.relayer_workflow_executions (alert_id);
