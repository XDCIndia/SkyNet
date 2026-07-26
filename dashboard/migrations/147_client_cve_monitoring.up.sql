-- Issue #705: Client-version CVE matching and exploitable-build alerting
-- Creates skynet.node_cve_status: one row per (node, CVE) currently matched
-- by the ClientCveMonitor job (lib/client-cve-monitor.ts) against the
-- curated CLIENT_CVE_REGISTRY. Rows are upserted on every scan and deleted
-- when the node upgrades to a fixed build, so the table always reflects the
-- current vulnerable-build state. Read by GET /api/v1/clients/cves and the
-- dashboard fleet banner / per-node flag.
CREATE TABLE IF NOT EXISTS skynet.node_cve_status (
  node_id        UUID NOT NULL REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  cve_id         TEXT NOT NULL,
  severity       TEXT NOT NULL DEFAULT 'warning' CHECK (severity IN ('critical', 'warning')),
  exploitable    BOOLEAN NOT NULL DEFAULT FALSE,
  client_version TEXT,
  first_seen_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (node_id, cve_id)
);

COMMENT ON TABLE skynet.node_cve_status IS 'Per-node flags for client builds matching the CVE registry; maintained by the ClientCveMonitor job (#705)';
