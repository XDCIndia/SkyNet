-- Migration 194 down: Metric Retention Lifecycle (Issue #681)
DROP FUNCTION IF EXISTS skynet.rollup_node_metrics_1h(INTERVAL);
DROP TABLE IF EXISTS skynet.cold_tier_exports;
DROP TABLE IF EXISTS skynet.node_metrics_hourly;
