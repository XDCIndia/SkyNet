-- Migration 206 (up): validator uptime SLO configurations (Issue #639).
--
-- Stores SLO targets used by the error-budget / burn-rate evaluation served
-- from GET /api/v1/validators/slo. One row per scope:
--   'network'          — default SLO applied to every validator without an
--                        address-specific row
--   '0x…' (lowercase)  — per-validator override
--
-- The evaluation itself is computed on the fly from skynet.sealing_stats
-- (migration 106); this table only holds the targets/thresholds. When the
-- table is missing or has no matching row the API falls back to the
-- VALIDATOR_SLO_* environment defaults (see lib/slo-budgets.ts).

CREATE TABLE IF NOT EXISTS skynet.validator_slo_configs (
  scope                TEXT         PRIMARY KEY,
  target_pct           NUMERIC(5,2) NOT NULL DEFAULT 99.50
                       CHECK (target_pct > 0 AND target_pct < 100),
  window_days          INT          NOT NULL DEFAULT 30
                       CHECK (window_days BETWEEN 1 AND 90),
  fast_burn_threshold  NUMERIC(8,2) NOT NULL DEFAULT 10
                       CHECK (fast_burn_threshold > 0),
  slow_burn_threshold  NUMERIC(8,2) NOT NULL DEFAULT 2
                       CHECK (slow_burn_threshold > 0),
  created_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
