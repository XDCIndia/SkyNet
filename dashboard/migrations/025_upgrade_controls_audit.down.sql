-- Migration 025 rollback

DROP TABLE IF EXISTS skynet.notifications;
DROP TABLE IF EXISTS skynet.upgrade_plan_audit_log;

ALTER TABLE skynet.upgrade_plans
    DROP COLUMN IF EXISTS paused_at,
    DROP COLUMN IF EXISTS cancelled_at;
