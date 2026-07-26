-- Migration 131 (down): remove fleet/status columns from nodes.
-- NOTE: dropping columns is destructive; only run this on a fresh restore.
ALTER TABLE skynet.nodes
  DROP COLUMN IF EXISTS ipv6,
  DROP COLUMN IF EXISTS node_type,
  DROP COLUMN IF EXISTS sync_mode,
  DROP COLUMN IF EXISTS email,
  DROP COLUMN IF EXISTS telegram,
  DROP COLUMN IF EXISTS enode,
  DROP COLUMN IF EXISTS docker_image,
  DROP COLUMN IF EXISTS agent_url,
  DROP COLUMN IF EXISTS rpc_url,
  DROP COLUMN IF EXISTS sync_percent,
  DROP COLUMN IF EXISTS agent_key,
  DROP COLUMN IF EXISTS api_key;
