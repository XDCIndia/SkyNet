-- 233: create skynet.node_actions (#1042).
--
-- No CREATE TABLE for this name exists anywhere in the repo. This migration
-- creates only the table -- app/api/v2/nodes/[id]/actions/route.ts (v2,
-- out of scope to edit per the #1042 file-ownership split; another agent
-- may be working on v2 routes) already writes to it defensively today and
-- needs no code change for this fix to take effect.
--
-- Verdict: CREATE. app/api/v2/nodes/[id]/actions/route.ts POST is a real,
-- API-key-gated (timing-safe compare, fails closed if unset -- #509)
-- feature: restart/rollback/resync/add-peer, each dispatched to the node's
-- SkyOne agent via guardedFetch() (SSRF-screened, #965), with rollback
-- additionally gated behind DASHBOARD_ALLOW_ROLLBACK. After the action
-- fires, it INSERTs an audit row into skynet.node_actions wrapped in its own
-- try/catch ("Table may not exist yet") -- so every action taken through
-- this route has silently produced zero audit rows in production, exactly
-- the #1042 defect class. No in-repo reader exists yet (this is a
-- write-only audit trail today, like skynet.compliance_log before a GET
-- route existed for it) -- that is an acceptable shape for an append-only
-- action log and is not grounds to delete the feature or the writer.
--
-- Column list and types taken verbatim from that INSERT
-- (node_id, action, payload, performed_at). node_id is UUID to match
-- skynet.nodes.id (migrations/001_initial_schema.up.sql). The route's
-- `ON CONFLICT DO NOTHING` has no target and needs none -- it is a
-- defensive no-op guard, not a real dedup key, so no UNIQUE constraint is
-- added here.
CREATE TABLE IF NOT EXISTS skynet.node_actions (
  id            BIGSERIAL PRIMARY KEY,
  node_id       UUID NOT NULL REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  action        VARCHAR(20) NOT NULL CHECK (action IN ('restart', 'rollback', 'resync', 'add-peer')),
  payload       JSONB,
  performed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_node_actions_node_time
  ON skynet.node_actions (node_id, performed_at DESC);
