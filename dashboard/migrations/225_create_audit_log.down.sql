-- Reverse of 225. Drops the audit trail table and its indexes.
--
-- Destructive: audit rows are append-only evidence of privileged actions and are
-- not reconstructible once dropped. Export before running this in any environment
-- where the trail matters.
DROP INDEX IF EXISTS skynet.idx_audit_log_target;
DROP INDEX IF EXISTS skynet.idx_audit_log_action;
DROP INDEX IF EXISTS skynet.idx_audit_log_actor;
DROP INDEX IF EXISTS skynet.idx_audit_log_created_at;
DROP TABLE IF EXISTS skynet.audit_log;
