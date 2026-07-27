-- Migration 197 (down): roll back the RBAC layer (Issue #680). All six
-- tables are configuration/audit state, not collected telemetry. Children
-- are dropped before parents; ON DELETE CASCADE keeps this consistent.

DROP TABLE IF EXISTS skynet.admin_audit_log;
DROP TABLE IF EXISTS skynet.sso_providers;
DROP TABLE IF EXISTS skynet.rbac_user_roles;
DROP TABLE IF EXISTS skynet.rbac_users;
DROP TABLE IF EXISTS skynet.rbac_roles;
DROP TABLE IF EXISTS skynet.organizations;
