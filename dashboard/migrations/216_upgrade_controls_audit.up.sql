-- Migration 025: Upgrade controls, audit log and notifications
-- Adds pause/resume/cancel support, audit trail, and in-app notifications.

ALTER TABLE skynet.upgrade_plans
    ADD COLUMN IF NOT EXISTS paused_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS skynet.upgrade_plan_audit_log (
    id BIGSERIAL PRIMARY KEY,
    plan_id INTEGER NOT NULL REFERENCES skynet.upgrade_plans(id) ON DELETE CASCADE,
    action VARCHAR(50) NOT NULL,
    actor VARCHAR(100) NOT NULL,
    details JSONB,
    created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_upgrade_audit_plan ON skynet.upgrade_plan_audit_log(plan_id);
CREATE INDEX IF NOT EXISTS idx_upgrade_audit_created ON skynet.upgrade_plan_audit_log(created_at);

CREATE TABLE IF NOT EXISTS skynet.notifications (
    id BIGSERIAL PRIMARY KEY,
    type VARCHAR(50) NOT NULL,
    title VARCHAR(255) NOT NULL,
    message TEXT NOT NULL,
    reference_type VARCHAR(50),
    reference_id INTEGER,
    status VARCHAR(20) DEFAULT 'unread' NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL,
    read_at TIMESTAMPTZ,
    CONSTRAINT notifications_status_check CHECK (
        status = ANY(ARRAY['unread', 'read'])
    )
);

CREATE INDEX IF NOT EXISTS idx_notifications_status ON skynet.notifications(status);
CREATE INDEX IF NOT EXISTS idx_notifications_created ON skynet.notifications(created_at);
CREATE INDEX IF NOT EXISTS idx_notifications_reference ON skynet.notifications(reference_type, reference_id);
