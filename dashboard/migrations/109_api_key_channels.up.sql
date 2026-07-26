-- Migration 109 (up): per-API-key WebSocket channel ACL (issue #503).
--
-- ws-server.ts authenticates external consumers against skynet.api_keys and
-- limits each key to the channels listed here. NULL/empty = no WS access for
-- the key (fail closed). Dashboard master keys come from the API_KEYS env var
-- and never touch this table, so existing deployments are unaffected.
--
-- The key also needs the `ws:read` (or `*`) entry in the existing
-- permissions column — same scope model as lib/auth.ts REST access.

ALTER TABLE skynet.api_keys
  ADD COLUMN IF NOT EXISTS ws_channels TEXT[] DEFAULT NULL;

COMMENT ON COLUMN skynet.api_keys.ws_channels IS
  'WS channel ACL (#503): channels this key may subscribe to on the WebSocket feed (nodes, blocks, metrics, incidents, peers, health). NULL or empty = no WS access.';
