-- Migration 133: Create issues table
-- Required by /api/v1/issues/* routes (report, list, resolve, trends).
CREATE TABLE IF NOT EXISTS skynet.issues (
  id BIGSERIAL PRIMARY KEY,
  node_id UUID REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  node_name VARCHAR(255),
  type VARCHAR(50) NOT NULL,
  severity VARCHAR(10) NOT NULL,
  title VARCHAR(255) NOT NULL,
  description TEXT,
  diagnostics JSONB,
  status VARCHAR(20) NOT NULL DEFAULT 'open',
  github_issue_url TEXT,
  github_pr_url TEXT,
  solution_code TEXT,
  solution_description TEXT,
  duplicate_of BIGINT REFERENCES skynet.issues(id) ON DELETE SET NULL,
  occurrence_count INTEGER NOT NULL DEFAULT 1,
  first_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_issues_node_id ON skynet.issues(node_id);
CREATE INDEX IF NOT EXISTS idx_issues_status ON skynet.issues(status, last_seen DESC);
CREATE INDEX IF NOT EXISTS idx_issues_severity ON skynet.issues(severity);
CREATE INDEX IF NOT EXISTS idx_issues_type ON skynet.issues(type);
CREATE INDEX IF NOT EXISTS idx_issues_last_seen ON skynet.issues(last_seen DESC);
CREATE INDEX IF NOT EXISTS idx_issues_duplicate_of ON skynet.issues(duplicate_of) WHERE duplicate_of IS NOT NULL;
