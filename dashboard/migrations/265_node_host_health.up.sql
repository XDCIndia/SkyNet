-- 265: per-heartbeat host health block from the agents (#1170 #1179 #1180 #1181 #1182 #1184):
-- client-process resources, host saturation, data-disk fs health, client unit state,
-- boot time, network health and hardware health. One JSONB document per sample keeps
-- the hot skynet.node_metrics table untouched; old agents simply never write a row.
CREATE TABLE IF NOT EXISTS skynet.node_host_health (
  id                  BIGSERIAL PRIMARY KEY,
  node_id             UUID NOT NULL REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  collected_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  boot_time           TIMESTAMPTZ,
  planned_maintenance BOOLEAN NOT NULL DEFAULT false,
  data                JSONB NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_node_host_health_node_time
  ON skynet.node_host_health (node_id, collected_at DESC);
CREATE INDEX IF NOT EXISTS idx_node_host_health_time
  ON skynet.node_host_health (collected_at DESC);
