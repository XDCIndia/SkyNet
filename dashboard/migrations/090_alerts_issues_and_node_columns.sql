-- 008: Add alerts/issues tables and missing node columns
--
-- skynet.alerts and skynet.issues are queried by app/api/v1/alerts/* and
-- app/api/v1/issues/* but were not defined in any prior migration. Likewise
-- several columns referenced by queries (chain_data_size, ipv4, network,
-- node_type, etc.) were never added to skynet.nodes or skynet.node_metrics.
--
-- Column types inferred from the INSERT/SELECT shape in:
--   app/api/v1/nodes/heartbeat/route.ts
--   app/api/v1/alerts/evaluate/route.ts
--   app/api/v1/issues/route.ts
--   app/api/v1/fleet/status/route.ts

-- ---------- alerts ----------
CREATE TABLE IF NOT EXISTS skynet.alerts (
  id              BIGSERIAL PRIMARY KEY,
  rule_id         UUID REFERENCES skynet.alert_rules(id) ON DELETE SET NULL,
  node_id         UUID REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  node_name       VARCHAR(100),
  severity        VARCHAR(20) NOT NULL DEFAULT 'warning',
  title           TEXT NOT NULL,
  message         TEXT,
  status          VARCHAR(20) NOT NULL DEFAULT 'active',
  fingerprint     TEXT UNIQUE,
  triggered_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  acknowledged_at TIMESTAMPTZ,
  acknowledged_by TEXT,
  resolved_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_alerts_status_triggered ON skynet.alerts(status, triggered_at DESC);
CREATE INDEX IF NOT EXISTS idx_alerts_node ON skynet.alerts(node_id);

-- ---------- issues ----------
CREATE TABLE IF NOT EXISTS skynet.issues (
  id                   BIGSERIAL PRIMARY KEY,
  node_id              UUID REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  node_name            VARCHAR(100),
  type                 VARCHAR(50) NOT NULL,
  severity             VARCHAR(20) NOT NULL DEFAULT 'medium',
  title                TEXT NOT NULL,
  description          TEXT,
  diagnostics          JSONB,
  status               VARCHAR(20) NOT NULL DEFAULT 'open',
  github_issue_url     TEXT,
  github_pr_url        TEXT,
  solution_code        TEXT,
  solution_description TEXT,
  duplicate_of         BIGINT REFERENCES skynet.issues(id) ON DELETE SET NULL,
  occurrence_count     INT NOT NULL DEFAULT 1,
  first_seen           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at          TIMESTAMPTZ,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_issues_status_severity ON skynet.issues(status, severity);
CREATE INDEX IF NOT EXISTS idx_issues_node ON skynet.issues(node_id);

-- ---------- alert_rules.rule_type alias ----------
-- Code queries `ar.rule_type` but the column is named `condition_type`.
ALTER TABLE skynet.alert_rules
  ADD COLUMN IF NOT EXISTS rule_type VARCHAR(50);
UPDATE skynet.alert_rules SET rule_type = condition_type WHERE rule_type IS NULL;

-- ---------- skynet.nodes: columns referenced by queries ----------
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS ipv4           INET;
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS ipv6           INET;
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS client_type    VARCHAR(50);
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS client_version VARCHAR(100);
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS node_type      VARCHAR(50);
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS network        VARCHAR(50);
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS chain_id       BIGINT;
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS sync_mode      VARCHAR(20);
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS email          VARCHAR(255);
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS telegram       VARCHAR(100);
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS enode          TEXT;
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS coinbase       VARCHAR(50);
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS docker_image   VARCHAR(255);

-- ---------- skynet.node_metrics: columns referenced by queries ----------
ALTER TABLE skynet.node_metrics ADD COLUMN IF NOT EXISTS chain_data_size  BIGINT;
ALTER TABLE skynet.node_metrics ADD COLUMN IF NOT EXISTS database_size    BIGINT;
ALTER TABLE skynet.node_metrics ADD COLUMN IF NOT EXISTS storage_type     VARCHAR(20);
ALTER TABLE skynet.node_metrics ADD COLUMN IF NOT EXISTS iops_estimate    INT;
ALTER TABLE skynet.node_metrics ADD COLUMN IF NOT EXISTS client_version   VARCHAR(100);
ALTER TABLE skynet.node_metrics ADD COLUMN IF NOT EXISTS os_type          VARCHAR(50);
ALTER TABLE skynet.node_metrics ADD COLUMN IF NOT EXISTS os_release       VARCHAR(100);
ALTER TABLE skynet.node_metrics ADD COLUMN IF NOT EXISTS os_arch          VARCHAR(20);
ALTER TABLE skynet.node_metrics ADD COLUMN IF NOT EXISTS kernel_version   VARCHAR(100);
ALTER TABLE skynet.node_metrics ADD COLUMN IF NOT EXISTS stall_hours      REAL;
ALTER TABLE skynet.node_metrics ADD COLUMN IF NOT EXISTS stalled_at_block BIGINT;
ALTER TABLE skynet.node_metrics ADD COLUMN IF NOT EXISTS health_score     REAL;
ALTER TABLE skynet.node_metrics ADD COLUMN IF NOT EXISTS is_syncing       BOOLEAN;

-- Additional columns surfaced during endpoint testing (round 2):
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS last_heartbeat TIMESTAMPTZ;
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS last_seen      TIMESTAMPTZ;
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS block_height   BIGINT;
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS agent_url      TEXT;
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS rpc_url        TEXT;
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS sync_percent   REAL;
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS peer_count     INT;
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS status         VARCHAR(20);
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS fingerprint    TEXT;

ALTER TABLE skynet.incidents ADD COLUMN IF NOT EXISTS last_seen  TIMESTAMPTZ;

-- Round 3: surfaced after restart
ALTER TABLE skynet.nodes      ADD COLUMN IF NOT EXISTS agent_key  TEXT;
