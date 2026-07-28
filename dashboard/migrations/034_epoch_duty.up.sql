-- Penalty / Slashing Radar (#471) + Sealing-Slot Accountability (#473)
-- Stores per-epoch masternode duty reports from the SkyOne agent heartbeat
-- (`epochDuty` field) and the resulting penalty-risk state per node.

CREATE TABLE IF NOT EXISTS skynet.node_epoch_duty (
  id BIGSERIAL PRIMARY KEY,
  node_id UUID NOT NULL REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  epoch INT NOT NULL,
  in_set BOOLEAN,
  set_index INT,
  set_size INT,
  epoch_start_block BIGINT,
  assigned INT NOT NULL DEFAULT 0,
  sealed INT NOT NULL DEFAULT 0,
  missed INT NOT NULL DEFAULT 0,
  next_block_in BIGINT,
  clock_offset_ms INT,
  summarized BOOLEAN NOT NULL DEFAULT false,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (node_id, epoch)
);

CREATE INDEX IF NOT EXISTS idx_epoch_duty_node_epoch
  ON skynet.node_epoch_duty (node_id, epoch DESC);

-- One row per detected slot miss (proven on-chain by the agent).
-- UNIQUE(node_id, epoch, miss_count) gives idempotent insert-on-increment.
CREATE TABLE IF NOT EXISTS skynet.slot_miss_events (
  id BIGSERIAL PRIMARY KEY,
  node_id UUID NOT NULL REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  epoch INT NOT NULL,
  miss_count INT NOT NULL,
  assigned INT NOT NULL DEFAULT 0,
  detected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (node_id, epoch, miss_count)
);

CREATE INDEX IF NOT EXISTS idx_slot_miss_node_time
  ON skynet.slot_miss_events (node_id, detected_at DESC);

-- Rolling penalty-risk state, maintained by the penalty radar job.
CREATE TABLE IF NOT EXISTS skynet.node_penalty_risk (
  node_id UUID PRIMARY KEY REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  risk_level VARCHAR(10) NOT NULL DEFAULT 'none'
    CHECK (risk_level IN ('none', 'watch', 'warning', 'critical')),
  miss_rate NUMERIC(6,4),
  eta_epochs NUMERIC(10,2),
  reason TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
