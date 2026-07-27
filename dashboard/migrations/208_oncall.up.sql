-- Migration 208 (up): On-call rotations and schedules (Issue #637)
--
-- Storage for the on-call scheduling subsystem (dashboard/lib/oncall.ts and
-- the /api/v1/oncall routes):
--
--   oncall_schedules — one row per rotation schedule. time_zone (IANA name)
--                      is the zone handoff wall-clock times are computed in,
--                      so weekly/daily handoffs stay at the same local time
--                      across DST transitions.
--   oncall_layers    — stacked rotation layers per schedule (PagerDuty-style).
--                      Each layer carries an ordered participants list (jsonb,
--                      [{ "user": "alice", "contact": { "type": "slack", ... } }])
--                      and rotates round-robin: the rotation index advances
--                      once per handoff interval (daily = 1 day, weekly = 7
--                      days, custom = handoff_interval_days), never per query.
--                      Among started layers the highest layer_index wins.
--   oncall_overrides — PTO / swap shifts. An override whose [starts_at, ends_at)
--                      window covers the query instant takes precedence over
--                      every base layer and expires automatically once
--                      ends_at passes — no cleanup job required.
--
-- "Who is on call now" is computed in code (lib/oncall.ts resolveOnCall):
-- active override → highest started layer → nobody.
--
-- Idempotent. Rollback: 208_oncall.down.sql

CREATE TABLE IF NOT EXISTS skynet.oncall_schedules (
  id          BIGSERIAL PRIMARY KEY,
  name        VARCHAR(120) NOT NULL,
  description TEXT,
  time_zone   VARCHAR(64)  NOT NULL DEFAULT 'UTC',
  is_active   BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE skynet.oncall_schedules IS 'On-call rotation schedules; time_zone is the IANA zone handoff wall-clock times are computed in (#637)';

-- Case-insensitive name dedup so the API can return 409 instead of doubles.
CREATE UNIQUE INDEX IF NOT EXISTS idx_oncall_schedules_name
  ON skynet.oncall_schedules (lower(name));

CREATE INDEX IF NOT EXISTS idx_oncall_schedules_active
  ON skynet.oncall_schedules (is_active)
  WHERE is_active;

CREATE TABLE IF NOT EXISTS skynet.oncall_layers (
  id                    BIGSERIAL PRIMARY KEY,
  schedule_id           BIGINT       NOT NULL REFERENCES skynet.oncall_schedules(id) ON DELETE CASCADE,
  layer_index           INT          NOT NULL DEFAULT 0,
  rotation_type         VARCHAR(10)  NOT NULL DEFAULT 'weekly',
  participants          JSONB        NOT NULL DEFAULT '[]'::jsonb,
  start_at              TIMESTAMPTZ  NOT NULL,
  handoff_interval_days INT          NOT NULL DEFAULT 7,
  created_at            TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT oncall_layers_rotation_type_check
    CHECK (rotation_type IN ('daily', 'weekly', 'custom')),
  CONSTRAINT oncall_layers_handoff_interval_check
    CHECK (handoff_interval_days > 0),
  CONSTRAINT oncall_layers_participants_check
    CHECK (jsonb_typeof(participants) = 'array')
);

COMMENT ON TABLE skynet.oncall_layers IS 'Stacked rotation layers per on-call schedule; participants is an ordered jsonb list rotated round-robin once per handoff interval (#637)';

-- One row per (schedule, position) — layer_index is the precedence order.
CREATE UNIQUE INDEX IF NOT EXISTS idx_oncall_layers_schedule_index
  ON skynet.oncall_layers (schedule_id, layer_index);

CREATE TABLE IF NOT EXISTS skynet.oncall_overrides (
  id          BIGSERIAL PRIMARY KEY,
  schedule_id BIGINT       NOT NULL REFERENCES skynet.oncall_schedules(id) ON DELETE CASCADE,
  user_ref    VARCHAR(120) NOT NULL,
  starts_at   TIMESTAMPTZ  NOT NULL,
  ends_at     TIMESTAMPTZ  NOT NULL,
  reason      TEXT,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT oncall_overrides_window_check
    CHECK (ends_at > starts_at)
);

COMMENT ON TABLE skynet.oncall_overrides IS 'PTO / swap overrides: while [starts_at, ends_at) covers now the override user replaces the base rotation member (#637)';

-- Lookup pattern: active overrides for one schedule, most recent first.
CREATE INDEX IF NOT EXISTS idx_oncall_overrides_schedule_window
  ON skynet.oncall_overrides (schedule_id, ends_at DESC);
