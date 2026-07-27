-- Migration 210 (up): blast broadcast per-node delivery tracking (#499).
--
-- Migration 118 gave the foundation a way to publish a network-wide notice
-- that renders as a dashboard banner. This migration adds the "blast" half
-- of #499: every broadcast can be fanned out to every registered operator
-- via their configured alert channels, with one skynet.broadcast_deliveries
-- row per (broadcast, node, channel) so compliance is measurable
-- (sent/failed/acked, attempts, last_error).
--
-- broadcasts.sent_at records when the fan-out last ran (NULL = never
-- dispatched, e.g. a banner-only announcement created via /api/v1/broadcasts).

ALTER TABLE skynet.broadcasts
  ADD COLUMN IF NOT EXISTS sent_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS skynet.broadcast_deliveries (
  id BIGSERIAL PRIMARY KEY,
  broadcast_id INTEGER NOT NULL REFERENCES skynet.broadcasts(id) ON DELETE CASCADE,
  node_id UUID NOT NULL REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  channel_type VARCHAR(20) NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sent', 'failed', 'acked')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT broadcast_deliveries_unique UNIQUE (broadcast_id, node_id, channel_type)
);

-- Delivery dashboard: GET /api/v2/admin/broadcasts/:id/deliveries filters by
-- broadcast + status.
CREATE INDEX IF NOT EXISTS idx_broadcast_deliveries_broadcast
  ON skynet.broadcast_deliveries (broadcast_id, status);

-- Retry sweep: the BroadcastDeliveryRetry job scans failed rows whose
-- backoff window has elapsed.
CREATE INDEX IF NOT EXISTS idx_broadcast_deliveries_retry
  ON skynet.broadcast_deliveries (status, updated_at)
  WHERE status = 'failed';

-- No self-registration here (#787): the runner (lib/db/migrate.ts) already
-- writes its own ledger row into skynet.schema_migrations after this file
-- succeeds. skynet.migrations is a legacy table created only by the
-- deprecated db:init:legacy schema dump, not by any migration, so inserting
-- into it here aborted a fresh `npm run db:migrate` run at this migration.
