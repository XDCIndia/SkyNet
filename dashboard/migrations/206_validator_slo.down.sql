-- Migration 206 (down): roll back validator uptime SLO configurations
-- (Issue #639). Alerts already raised in skynet.alerts are kept (history);
-- only the SLO config table is dropped.

DROP TABLE IF EXISTS skynet.validator_slo_configs;
