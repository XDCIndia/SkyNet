-- Migration 130 (down): remove fleet/status columns from node_metrics.
-- NOTE: dropping columns is destructive; only run this on a fresh restore.
ALTER TABLE skynet.node_metrics
  DROP COLUMN IF EXISTS chain_data_size,
  DROP COLUMN IF EXISTS database_size,
  DROP COLUMN IF EXISTS storage_type,
  DROP COLUMN IF EXISTS iops_estimate,
  DROP COLUMN IF EXISTS os_type,
  DROP COLUMN IF EXISTS os_release,
  DROP COLUMN IF EXISTS os_arch,
  DROP COLUMN IF EXISTS kernel_version,
  DROP COLUMN IF EXISTS health_score;
