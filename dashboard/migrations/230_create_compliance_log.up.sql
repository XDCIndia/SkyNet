-- 230: create skynet.compliance_log (#1042).
--
-- services/compliance-log.ts has its own CREATE TABLE IF NOT EXISTS inline
-- (an ensureTable() DDL call, not a migrations/ file), so it has never run
-- either -- same root cause as the other five tables in #1042.
--
-- Verdict: CREATE -- overriding the issue body's hypothesis that this is
-- "the clearest candidate for deletion" / "no route references it at all".
-- That was true only in the narrow sense that no route embeds
-- `skynet.compliance_log` as literal SQL text; it does not hold once you
-- follow the abstraction. logAction() (services/compliance-log.ts:98) is
-- called, unconditionally on real request paths, from six route files:
--   app/api/v1/oncall/schedules/route.ts (POST)
--   app/api/v1/oncall/schedules/[id]/route.ts (PUT, DELETE)
--   app/api/v1/oncall/schedules/[id]/overrides/route.ts (POST, DELETE)
--   app/api/v1/sla/route.ts (POST)
--   app/api/v1/sla/[id]/route.ts (PUT, DELETE)
--   app/api/v1/sla/report-shared.ts (report generation, 2 call sites)
-- All of these back real, reachable pages -- app/oncall/page.tsx and
-- app/sla/page.tsx both exist and call these routes, so this is not a
-- dead-code path and deleting it would remove a user-facing feature (the
-- issue's own "do not delete a page" guardrail applies).
--
-- logAction() swallows insert errors (by design, "compliance logging must
-- not break request flow") and ensureTable() swallows its own DDL errors
-- too -- so the absence of this table has been silently dropping every
-- oncall/SLA compliance-audit entry ever written, since #73 introduced the
-- service. Creating the table (rather than deleting the reader) is what
-- makes the audit trail the feature was built for actually start recording.
--
-- Column shape and indexes taken verbatim from the ensureTable() DDL at
-- services/compliance-log.ts:53-71, which this migration supersedes -- that
-- inline DDL becomes a no-op once this migration has run (CREATE TABLE IF
-- NOT EXISTS against an already-existing table), left in place rather than
-- removed since it is a harmless, already-defensive fallback.
CREATE TABLE IF NOT EXISTS skynet.compliance_log (
  id            BIGSERIAL PRIMARY KEY,
  actor         TEXT NOT NULL,
  action        TEXT NOT NULL,
  resource_type TEXT,
  resource_id   TEXT,
  details       JSONB,
  ip_address    TEXT,
  user_agent    TEXT,
  logged_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_compliance_log_actor_time
  ON skynet.compliance_log (actor, logged_at DESC);
CREATE INDEX IF NOT EXISTS idx_compliance_log_action_time
  ON skynet.compliance_log (action, logged_at DESC);
