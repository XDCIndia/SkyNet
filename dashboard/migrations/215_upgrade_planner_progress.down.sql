-- Migration 024: Downgrade

ALTER TABLE skynet.command_queue DROP COLUMN IF EXISTS error_message;

DROP INDEX IF EXISTS skynet.idx_command_queue_upgrade_plan;
ALTER TABLE skynet.command_queue
    DROP COLUMN IF EXISTS upgrade_plan_id,
    DROP COLUMN IF EXISTS source,
    DROP COLUMN IF EXISTS acknowledged_by,
    DROP COLUMN IF EXISTS acknowledged_at;

DROP INDEX IF EXISTS skynet.idx_upgrade_progress_node;
DROP INDEX IF EXISTS skynet.idx_upgrade_progress_plan;
DROP TABLE IF EXISTS skynet.upgrade_plan_node_progress;
