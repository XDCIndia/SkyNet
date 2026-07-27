-- Migration 173 (up): ML-style alert clustering + probable-origin ranking (issue #749).
--
-- AIOps noise reduction: simultaneous alerts across an operator's fleet are
-- correlated into ONE grouped incident (skynet.alert_clusters) instead of
-- paging per alert. Each member alert (skynet.alert_cluster_members) carries
-- an origin_score so the dashboard can show a ranked list of probable
-- origins, learned from historical incidents (past clusters + operator
-- feedback). One notification is sent per grouped incident; member alerts
-- stay individually visible in skynet.alerts / the alerts UI.

-- ─── skynet.alert_clusters — one row per grouped incident ───────────────────

CREATE TABLE IF NOT EXISTS skynet.alert_clusters (
  id            BIGSERIAL PRIMARY KEY,
  -- Idempotency key for cluster creation: dominant rule type + window bucket.
  -- Two racing workers cannot create duplicate clusters for the same storm.
  cluster_key   VARCHAR(300) NOT NULL,
  title         VARCHAR(300) NOT NULL,
  status        VARCHAR(20)  NOT NULL DEFAULT 'active'
                CHECK (status IN ('active','acknowledged','resolved')),
  -- Highest severity among member alerts (escalates as members are added).
  severity      VARCHAR(10)  NOT NULL DEFAULT 'warning'
                CHECK (severity IN ('critical','warning','info')),
  rule_types    TEXT[]       NOT NULL DEFAULT '{}',
  started_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  last_alert_at TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  resolved_at   TIMESTAMPTZ,
  -- Set when the single grouped-incident notification was sent (fan-out
  -- suppression: member alerts do NOT notify individually).
  notified_at   TIMESTAMPTZ,
  -- #749 feedback signal: the operator-confirmed origin node and outcome are
  -- stored to improve future probable-origin ranking. Clusters marked
  -- 'false_positive' are excluded from the ranking history.
  confirmed_origin_node_id UUID,
  feedback_outcome VARCHAR(20) CHECK (feedback_outcome IN ('confirmed','false_positive')),
  feedback_by    VARCHAR(100),
  feedback_at    TIMESTAMPTZ,
  -- Clustering signature snapshot used for similarity matching:
  -- { ruleTypes: string[], memberKeys: string[], networks: string[],
  --   countries: string[], clientTypes: string[], roles: string[] }
  metadata      JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_alert_clusters_key
  ON skynet.alert_clusters (cluster_key);

CREATE INDEX IF NOT EXISTS idx_alert_clusters_active
  ON skynet.alert_clusters (status, last_alert_at DESC);

-- ─── skynet.alert_cluster_members — member alerts + origin ranking ──────────

CREATE TABLE IF NOT EXISTS skynet.alert_cluster_members (
  id          BIGSERIAL PRIMARY KEY,
  cluster_id  BIGINT NOT NULL REFERENCES skynet.alert_clusters(id) ON DELETE CASCADE,
  alert_id    BIGINT NOT NULL REFERENCES skynet.alerts(id) ON DELETE CASCADE,
  node_id     UUID,
  node_name   VARCHAR(200),
  rule_type   VARCHAR(50),
  severity    VARCHAR(10),
  -- Probable-origin ranking (#749): 0..1, refreshed as members join and as
  -- history accumulates. NULL until the first ranking pass.
  origin_score    DOUBLE PRECISION,
  origin_reasons  JSONB NOT NULL DEFAULT '[]'::jsonb,
  added_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- One alert belongs to at most one cluster (idempotent re-delivery).
  CONSTRAINT alert_cluster_members_alert_unique UNIQUE (alert_id)
);

CREATE INDEX IF NOT EXISTS idx_alert_cluster_members_cluster
  ON skynet.alert_cluster_members (cluster_id, origin_score DESC NULLS LAST);
