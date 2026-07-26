-- Migration 109 (down): drop the per-API-key WS channel ACL (#503).

ALTER TABLE skynet.api_keys
  DROP COLUMN IF EXISTS ws_channels;
