-- Migration 180 (up): Post-upgrade rollout health gate — canary cohort
-- verification (Issue #731)
--
-- Audit log of rollout-gate evaluations against upgrade plans
-- (skynet.upgrade_plans). Each row is one gate run: the cohort that was
-- checked (canary subset or the full fleet), the thresholds in force, the
-- aggregate verdict and the per-node health breakdown produced by
-- evaluateGate() (dashboard/lib/rollout-gate.ts) from recent
-- skynet.node_metrics samples.
--
--   plan_id         — the upgrade plan being rolled out (CASCADE delete:
--                     gate history dies with the plan).
--   cohort          — canary | fleet. A canary-strategy plan must pass the
--                     canary gate before the fleet rollout proceeds.
--   status          — pending | passed | failed | halted. 'pending' rows are
--                     created before evaluation completes; 'halted' means the
--                     gate could not verify the cohort (no metrics) and the
--                     rollout must NOT proceed.
--   thresholds      — GateThresholds snapshot used for the run (JSONB), so a
--                     verdict stays auditable even if defaults change later.
--   results         — full GateVerdict JSONB (per-node reasons, referenceTip).
--   healthy_percent — denormalized for dashboards/alerting.
--
-- Managed via /api/v1/upgrades/plans/[id]/gate — POST evaluates and records,
-- GET lists the plan's gate history.
--
-- Idempotent. Rollback: 180_rollout_health_gates.down.sql

CREATE TABLE IF NOT EXISTS skynet.rollout_health_gates (
  id              BIGSERIAL PRIMARY KEY,
  plan_id         INT          NOT NULL REFERENCES skynet.upgrade_plans(id) ON DELETE CASCADE,
  cohort          VARCHAR(16)  NOT NULL DEFAULT 'canary',
  status          VARCHAR(16)  NOT NULL DEFAULT 'pending',
  node_ids        UUID[]       NOT NULL DEFAULT '{}',
  thresholds      JSONB        NOT NULL DEFAULT '{}',
  results         JSONB,
  healthy_percent REAL,
  evaluated_at    TIMESTAMPTZ,
  evaluated_by    VARCHAR(120),
  notes           TEXT,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT rollout_health_gates_cohort_check
    CHECK (cohort IN ('canary', 'fleet')),
  CONSTRAINT rollout_health_gates_status_check
    CHECK (status IN ('pending', 'passed', 'failed', 'halted')),
  CONSTRAINT rollout_health_gates_healthy_percent_check
    CHECK (healthy_percent IS NULL OR (healthy_percent >= 0 AND healthy_percent <= 100))
);

-- Gate history is read per plan, newest first.
CREATE INDEX IF NOT EXISTS idx_rollout_health_gates_plan
  ON skynet.rollout_health_gates (plan_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_rollout_health_gates_status
  ON skynet.rollout_health_gates (status);
