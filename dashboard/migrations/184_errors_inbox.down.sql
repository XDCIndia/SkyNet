-- Issue #692: rollback — drop the errors inbox + RUM tables.
DROP TABLE IF EXISTS skynet.rum_events;
DROP TABLE IF EXISTS skynet.error_events;
DROP TABLE IF EXISTS skynet.error_groups;
