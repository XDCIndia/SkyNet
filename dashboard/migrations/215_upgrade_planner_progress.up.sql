-- Migration 024: Upgrade Planner progress tracking
-- Adds per-node upgrade progress and links command_queue to upgrade plans.

CREATE TABLE IF NOT EXISTS skynet.upgrade_plan_node_progress (
    id BIGSERIAL PRIMARY KEY,
    plan_id INTEGER NOT NULL REFERENCES skynet.upgrade_plans(id) ON DELETE CASCADE,
    node_id UUID NOT NULL REFERENCES skynet.nodes(id) ON DELETE CASCADE,
    status VARCHAR(20) DEFAULT 'pending' NOT NULL,
    previous_version VARCHAR(100),
    target_version VARCHAR(100),
    started_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    result JSONB,
    error_message TEXT,
    UNIQUE(plan_id, node_id),
    CONSTRAINT upgrade_plan_node_progress_status_check CHECK (
        status = ANY(ARRAY['pending', 'in_progress', 'completed', 'failed', 'skipped'])
    )
);

CREATE INDEX IF NOT EXISTS idx_upgrade_progress_plan ON skynet.upgrade_plan_node_progress(plan_id);
CREATE INDEX IF NOT EXISTS idx_upgrade_progress_node ON skynet.upgrade_plan_node_progress(node_id);

ALTER TABLE skynet.command_queue
    ADD COLUMN IF NOT EXISTS acknowledged_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS acknowledged_by VARCHAR(100),
    ADD COLUMN IF NOT EXISTS source VARCHAR(50) DEFAULT 'manual',
    ADD COLUMN IF NOT EXISTS upgrade_plan_id INTEGER REFERENCES skynet.upgrade_plans(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_command_queue_upgrade_plan ON skynet.command_queue(upgrade_plan_id);

ALTER TABLE skynet.command_queue
    ADD COLUMN IF NOT EXISTS error_message TEXT;
