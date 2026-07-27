-- Migration 208 (down): roll back on-call rotations and schedules
-- (Issue #637). Layers and overrides reference the schedule with
-- ON DELETE CASCADE but are dropped explicitly for clarity.

DROP TABLE IF EXISTS skynet.oncall_overrides;
DROP TABLE IF EXISTS skynet.oncall_layers;
DROP TABLE IF EXISTS skynet.oncall_schedules;
