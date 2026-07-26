-- Migration 106 (down): drop the per-epoch sealing accountability cache
-- (Issue #473). Data is derived/recomputable, so dropping is safe.

DROP TABLE IF EXISTS skynet.sealing_stats;
