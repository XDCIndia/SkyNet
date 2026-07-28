-- 225: create skynet.audit_log — the table services/audit-log.ts has always written to.
--
-- #812 wired auditLog() into node delete, bulk-delete, alert acknowledge/resolve,
-- peer inject and peer ban/unban. All six paths write ZERO rows in production:
-- skynet.audit_log does not exist, and auditLog() catches "does not exist" and
-- downgrades it to a warning, so the failure is invisible. getAuditLog() reads the
-- same table, so GET /api/v2/audit is broken for the same reason.
--
-- The unit tests pass because they mock the DB layer — a fix that reports green in
-- CI while being completely non-functional in production. This is the same
-- "declared but never applied" failure mode as migration 040 (whose 15 indexes had
-- to be re-applied by 214).
--
-- Note skynet.admin_audit_log (migration 197, RBAC) exists but is NOT the same
-- table: it has `detail` instead of `metadata`, lacks `target_name` and
-- `user_agent`, and marks target_type/target_id/detail/ip_address NOT NULL. It is
-- the RBAC admin trail with its own consumers, so repointing auditLog() at it
-- would both lose fields and force non-null values the callers do not have.
-- Creating the table the code was written against is the smaller, honest change.
--
-- Column shape is taken verbatim from the INSERT at services/audit-log.ts:83.
CREATE TABLE IF NOT EXISTS skynet.audit_log (
  id           BIGSERIAL PRIMARY KEY,
  actor        TEXT        NOT NULL,
  action       TEXT        NOT NULL,
  target_type  TEXT,
  target_id    TEXT,
  target_name  TEXT,
  metadata     JSONB,
  ip_address   TEXT,
  user_agent   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- getAuditLog() (services/audit-log.ts:167) orders by created_at DESC and filters
-- by actor / action / target. Without these, the audit page degrades as the table
-- grows — and an audit trail is append-only, so it only ever grows.
CREATE INDEX IF NOT EXISTS idx_audit_log_created_at ON skynet.audit_log (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_log_actor      ON skynet.audit_log (actor, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_log_action     ON skynet.audit_log (action, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_log_target     ON skynet.audit_log (target_type, target_id, created_at DESC);
