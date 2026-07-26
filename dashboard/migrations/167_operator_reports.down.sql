-- Issue #740: rollback — drop the scheduled operator report tables.
DROP TABLE IF EXISTS skynet.operator_reports;
DROP TABLE IF EXISTS skynet.operator_report_subscriptions;
