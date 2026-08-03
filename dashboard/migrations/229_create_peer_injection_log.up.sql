-- 229: create skynet.peer_injection_log (#1042).
--
-- Defined only in lib/db/migrations/004_peer_injection_log.sql, a directory
-- the migration runner never scans -- so this CREATE TABLE has never run
-- against the live database. DDL below is adapted from that file, with one
-- correction: its node_id column was declared TEXT, but skynet.nodes.id has
-- been UUID since migrations/001_initial_schema.up.sql and was never
-- altered -- a TEXT REFERENCES UUID foreign key does not typecheck in
-- Postgres ("incompatible types: text and uuid") and would fail to create.
-- Never having been run, that bug was never caught; fixed here rather than
-- reproduced.
--
-- Verdict: CREATE. Writer: app/api/v2/peers/inject/route.ts POST -- a real,
-- admin-gated (`hasPermission(auth, 'admin')`) batch peer-injection feature
-- that calls admin_addPeer on fleet nodes via guardedFetch, then INSERTs one
-- row per invocation recording injected/failed counts and source. Reader:
-- app/api/v1/nodes/[id]/peer-injection/route.ts GET, which
-- docs/SURFACE-CENSUS.md records as a data source of app/nodes/[id]/page.tsx
-- ("Last peer injection: 5 min ago (+12 peers)"). Both call sites already
-- wrap the query in try/catch against the missing table today, so once this
-- migration runs they simply stop hitting the catch branch -- no route
-- changes needed.
CREATE TABLE IF NOT EXISTS skynet.peer_injection_log (
  id              BIGSERIAL PRIMARY KEY,
  node_id         UUID NOT NULL REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  injected_count  INT NOT NULL DEFAULT 0,
  failed_count    INT NOT NULL DEFAULT 0,
  source          TEXT NOT NULL DEFAULT 'manual', -- 'manual' | 'auto' | 'skynet'
  injected_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_peer_injection_log_node_time
  ON skynet.peer_injection_log (node_id, injected_at DESC);

COMMENT ON TABLE skynet.peer_injection_log IS
  'Append-only log of peer injection events. Each row records how many peers were injected into a node and from which source.';
