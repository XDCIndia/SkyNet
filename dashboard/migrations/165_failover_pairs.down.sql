-- Migration 165 (down): drop failover-pair monitoring tables (#737).

DROP TABLE IF EXISTS skynet.failover_events;
DROP TABLE IF EXISTS skynet.failover_pairs;
