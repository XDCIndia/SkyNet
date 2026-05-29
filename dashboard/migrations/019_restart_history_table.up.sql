-- Migration #250 — create skynet.restart_history table
-- The route at app/api/v1/nodes/[id]/restarts/route.ts already exists but the
-- backing table was never created.  Also adds the three columns the route reads
-- from skynet.nodes (auto_heal_enabled, restart_count, last_restart_at).

-- Columns derived from the route:
--   id            UUID PK
--   node_id       UUID FK → skynet.nodes(id) ON DELETE CASCADE
--   restarted_at  TIMESTAMPTZ  (ORDER BY restarted_at DESC)
--   reason        TEXT
--   restart_type  VARCHAR(20)  ('soft', 'hard', …)
--   result        VARCHAR(20)  ('pending', 'success', 'failed')
--   blocks_before BIGINT
--   blocks_after  BIGINT       (set later via PATCH)
--   client_type   VARCHAR(50)

CREATE TABLE IF NOT EXISTS skynet.restart_history (
    id           UUID        NOT NULL DEFAULT gen_random_uuid(),
    node_id      UUID        NOT NULL,
    restarted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    reason       TEXT,
    restart_type VARCHAR(20)  NOT NULL DEFAULT 'soft',
    result       VARCHAR(20)  NOT NULL DEFAULT 'pending',
    blocks_before BIGINT,
    blocks_after  BIGINT,
    client_type  VARCHAR(50),
    CONSTRAINT restart_history_pkey PRIMARY KEY (id),
    CONSTRAINT restart_history_node_fk
        FOREIGN KEY (node_id) REFERENCES skynet.nodes(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_restart_history_node_time
    ON skynet.restart_history (node_id, restarted_at DESC);

-- Add columns to skynet.nodes that the GET handler reads
ALTER TABLE skynet.nodes
    ADD COLUMN IF NOT EXISTS auto_heal_enabled BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE skynet.nodes
    ADD COLUMN IF NOT EXISTS restart_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE skynet.nodes
    ADD COLUMN IF NOT EXISTS last_restart_at TIMESTAMPTZ;
