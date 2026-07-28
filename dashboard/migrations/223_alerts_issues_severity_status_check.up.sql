-- Migration 223: CHECK constraints on skynet.alerts.severity/status and
-- skynet.issues.severity (#808).
--
-- Neither column enforced its enum at the database layer — any string up to
-- the VARCHAR length was silently accepted. The allowed sets below are the
-- union of what application code actually writes and what's present in
-- production, verified read-only on 2026-07-28:
--
--   docker exec skynet-postgres psql -U skynet -d skynet -c \
--     "SELECT severity, COUNT(*) FROM skynet.alerts GROUP BY severity;"
--       critical | 497
--       warning  | 357
--   docker exec skynet-postgres psql -U skynet -d skynet -c \
--     "SELECT status, COUNT(*) FROM skynet.alerts GROUP BY status;"
--       resolved | 553
--       active   | 301
--   docker exec skynet-postgres psql -U skynet -d skynet -c \
--     "SELECT severity, COUNT(*) FROM skynet.issues GROUP BY severity;"
--       high     | 4
--
-- skynet.alerts.severity — code: lib/alert-engine.ts `export type
--   AlertSeverity = 'critical' | 'warning' | 'info'` (the type every
--   fire*Alert() helper is declared against). Production has no 'info' rows
--   today, but it's a real value the code writes (e.g. lib/expiry-monitor.ts
--   severityForDaysLeft()), so it stays in the allowed set rather than being
--   narrowed to just what happens to exist right now.
--
-- skynet.alerts.status — code: 'active' | 'acknowledged' | 'resolved'
--   (app/api/v1/alerts/active/route.ts PATCH, lib/alert-engine.ts). No
--   'acknowledged' rows exist in production today — consistent with #812's
--   finding that the acknowledge path exists but was never audited/exercised
--   at volume — but it is exactly what the PATCH acknowledge action writes.
--
-- skynet.issues.severity — code: app/api/v1/issues/report/route.ts's
--   creation schema is `z.enum(['critical','high','medium','low','info'])` —
--   a five-level scale, NOT the three-level alerts severity set. This is the
--   case #808 flagged explicitly: reusing the alerts
--   ('critical'|'warning'|'info') enum here, as the issue's own suggested
--   fix proposed, would have rejected every one of the 4 existing 'high'
--   rows in production. The constraint below matches what the code actually
--   writes instead of the issue's suggested (too-narrow) set.
--
-- CHECK constraints have no `IF NOT EXISTS` clause in Postgres, so this
-- follows the guarded-DO pattern migration 213 used for issues_status_check.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'alerts_severity_check'
  ) THEN
    ALTER TABLE skynet.alerts
      ADD CONSTRAINT alerts_severity_check
      CHECK (severity IN ('critical', 'warning', 'info'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'alerts_status_check'
  ) THEN
    ALTER TABLE skynet.alerts
      ADD CONSTRAINT alerts_status_check
      CHECK (status IN ('active', 'acknowledged', 'resolved'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'issues_severity_check'
  ) THEN
    ALTER TABLE skynet.issues
      ADD CONSTRAINT issues_severity_check
      CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info'));
  END IF;
END $$;
