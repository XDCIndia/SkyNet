-- Migration 130 (up): add fleet/status columns to node_metrics.
--
-- The fleet/status page queries chain_data_size, database_size, storage_type,
-- iops_estimate, os_type, os_release, os_arch, kernel_version and health_score
-- from node_metrics. These columns were already present in schema.sql but were
-- missing from older dev databases that had not run the intermediate
-- migrations. This migration makes the addition explicit and idempotent.

ALTER TABLE skynet.node_metrics
  ADD COLUMN IF NOT EXISTS chain_data_size BIGINT,
  ADD COLUMN IF NOT EXISTS database_size   BIGINT,
  ADD COLUMN IF NOT EXISTS storage_type    VARCHAR(50),
  ADD COLUMN IF NOT EXISTS iops_estimate   INTEGER,
  ADD COLUMN IF NOT EXISTS os_type         VARCHAR(50),
  ADD COLUMN IF NOT EXISTS os_release      VARCHAR(100),
  ADD COLUMN IF NOT EXISTS os_arch         VARCHAR(20),
  ADD COLUMN IF NOT EXISTS kernel_version  VARCHAR(100),
  ADD COLUMN IF NOT EXISTS health_score    REAL;
