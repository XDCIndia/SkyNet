-- Rollback for issue #683 (187_explorer_integrity.up.sql)
DROP TABLE IF EXISTS skynet.explorer_integrity_runs;
DROP TABLE IF EXISTS skynet.explorer_head_checks;
