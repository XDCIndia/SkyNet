-- Migration 181 (down): roll back node config drift detection (Issue #730).

DROP TABLE IF EXISTS skynet.node_config_drift_history;
DROP TABLE IF EXISTS skynet.node_config_drift;
