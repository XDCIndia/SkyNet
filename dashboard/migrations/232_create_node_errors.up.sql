-- 232: create skynet.node_errors (#1042).
--
-- No CREATE TABLE for this name exists anywhere in the repo.
--
-- Verdict: CREATE. app/api/v1/nodes/[id]/errors/route.ts is a fully built
-- feature, not a stub: POST validates a Zod schema, dedups by error type
-- within a rolling window (hasExistingError(), a SELECT against this
-- table), opens a GitHub issue via `gh issue create` on the first
-- occurrence, then INSERTs the report inside a transaction. GET reads the
-- same table for a node's error history, redacting error_message/details
-- for unauthenticated callers (#521). Both handlers are real, reachable,
-- auth-gated route logic.
--
-- Column list and types taken verbatim from the POST INSERT
-- (node_id, error_type, block_number, error_message, details,
-- github_issue_url) plus created_at (used by both ORDER BY and the
-- hasExistingError() window). node_id is UUID to match
-- skynet.nodes.id (migrations/001_initial_schema.up.sql).
CREATE TABLE IF NOT EXISTS skynet.node_errors (
  id                BIGSERIAL PRIMARY KEY,
  node_id           UUID NOT NULL REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  error_type        VARCHAR(50) NOT NULL CHECK (error_type IN ('bad_block', 'crash', 'sync_stall', 'peer_crisis')),
  block_number      BIGINT,
  error_message     TEXT,
  details           JSONB,
  github_issue_url  TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- hasExistingError(): SELECT ... WHERE node_id = $1 AND error_type = $2
--   AND created_at > NOW() - INTERVAL '<n> minutes' ORDER BY created_at DESC.
-- GET: SELECT ... WHERE node_id = $1 ORDER BY created_at DESC LIMIT 100.
CREATE INDEX IF NOT EXISTS idx_node_errors_node_type_time
  ON skynet.node_errors (node_id, error_type, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_node_errors_node_time
  ON skynet.node_errors (node_id, created_at DESC);
