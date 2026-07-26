-- Migration 167 (up): scheduled operator reports (Issue #740).
--
-- skynet.operator_report_subscriptions is the per-operator delivery
-- configuration: which email address receives the scheduled (monthly)
-- statement, on which day of the month it is generated (for the previous
-- calendar month, UTC), and the uptime SLA target the report measures each
-- masternode against.
--
-- skynet.operator_reports is the generation/delivery ledger: one row per
-- subscription and reporting period, holding the rendered PDF (BYTEA) and
-- the structured summary (JSONB) so delivery retries never recompute the
-- report. The (subscription_id, period_start, period_end) unique key makes
-- generation idempotent; status + attempts + last_error drive the retry
-- loop and the failure alert.

CREATE TABLE IF NOT EXISTS skynet.operator_report_subscriptions (
  id                 BIGSERIAL PRIMARY KEY,
  operator_id        BIGINT NOT NULL REFERENCES skynet.operators(id) ON DELETE CASCADE,
  email              TEXT NOT NULL,              -- delivery address
  schedule           TEXT NOT NULL DEFAULT 'monthly'
                     CHECK (schedule IN ('monthly')),
  day_of_month       INTEGER NOT NULL DEFAULT 1  -- UTC day the previous month's report runs
                     CHECK (day_of_month BETWEEN 1 AND 28),
  sla_target_percent NUMERIC(5,2) NOT NULL DEFAULT 99.90
                     CHECK (sla_target_percent > 0 AND sla_target_percent <= 100),
  enabled            BOOLEAN NOT NULL DEFAULT TRUE,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT operator_report_subscriptions_unique UNIQUE (operator_id, email)
);

CREATE INDEX IF NOT EXISTS idx_operator_report_subscriptions_operator
  ON skynet.operator_report_subscriptions (operator_id);

CREATE TABLE IF NOT EXISTS skynet.operator_reports (
  id              BIGSERIAL PRIMARY KEY,
  subscription_id BIGINT NOT NULL REFERENCES skynet.operator_report_subscriptions(id) ON DELETE CASCADE,
  period_start    TIMESTAMPTZ NOT NULL,
  period_end      TIMESTAMPTZ NOT NULL,
  status          TEXT NOT NULL DEFAULT 'generated'
                  CHECK (status IN ('generated', 'sent', 'failed')),
  summary         JSONB NOT NULL,                -- OperatorReportData (also powers future APIs)
  pdf             BYTEA NOT NULL,                -- rendered statement; retries re-send this artifact
  attempts        INTEGER NOT NULL DEFAULT 0,    -- delivery attempts so far
  last_error      TEXT,
  generated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  delivered_at    TIMESTAMPTZ,
  CONSTRAINT operator_reports_unique UNIQUE (subscription_id, period_start, period_end)
);

CREATE INDEX IF NOT EXISTS idx_operator_reports_subscription
  ON skynet.operator_reports (subscription_id, period_start DESC);
CREATE INDEX IF NOT EXISTS idx_operator_reports_retry
  ON skynet.operator_reports (status, attempts);

COMMENT ON TABLE skynet.operator_report_subscriptions IS 'Per-operator scheduled report delivery config (#740); monthly PDF/email SLA + rewards digest';
COMMENT ON TABLE skynet.operator_reports IS 'Generated operator report ledger (#740); status/attempts/last_error drive delivery retries and failure alerts';
