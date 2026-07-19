ALTER TABLE skynet.node_metrics
  DROP COLUMN IF EXISTS os_type,
  DROP COLUMN IF EXISTS os_release,
  DROP COLUMN IF EXISTS os_arch,
  DROP COLUMN IF EXISTS kernel_version,
  DROP COLUMN IF EXISTS health_score;
