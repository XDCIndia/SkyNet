-- Rollback for 140_explorer_watchdog.up.sql (#703)
DROP TABLE IF EXISTS skynet.explorer_watchdog_history;
DROP TABLE IF EXISTS skynet.explorer_watchdog;
