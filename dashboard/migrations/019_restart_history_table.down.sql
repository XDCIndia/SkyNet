-- Rollback for migration #250
DROP TABLE IF EXISTS skynet.restart_history;

ALTER TABLE skynet.nodes DROP COLUMN IF EXISTS auto_heal_enabled;
ALTER TABLE skynet.nodes DROP COLUMN IF EXISTS restart_count;
ALTER TABLE skynet.nodes DROP COLUMN IF EXISTS last_restart_at;
