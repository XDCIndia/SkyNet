-- Rollback for 220_health_probe.up.sql (Issue #809, D-02)
DROP TABLE IF EXISTS skynet.health_probe;
