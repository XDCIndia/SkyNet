-- Reverse of 230. Drops the institutional compliance audit log.
--
-- Destructive: compliance/audit entries are not reconstructible once
-- dropped. This is an append-only trail intended for institutional
-- validator audits (#73) -- confirm no retention obligation applies before
-- running this against any environment where the trail matters.
DROP INDEX IF EXISTS skynet.idx_compliance_log_action_time;
DROP INDEX IF EXISTS skynet.idx_compliance_log_actor_time;
DROP TABLE IF EXISTS skynet.compliance_log;
