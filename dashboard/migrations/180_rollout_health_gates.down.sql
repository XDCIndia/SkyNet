-- Migration 180 (down): drop the rollout health-gate audit table (#731).

DROP TABLE IF EXISTS skynet.rollout_health_gates;
