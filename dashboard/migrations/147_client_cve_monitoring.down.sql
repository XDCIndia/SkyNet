-- Rollback for 144_client_cve_monitoring.up.sql (#705)
DROP TABLE IF EXISTS skynet.node_cve_status;
