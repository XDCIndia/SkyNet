-- Migration 187 (down): roll back the token unlock/vesting tracker
-- (Issue #689). Schedule definitions are configuration only, so dropping the
-- table loses no collected telemetry.

DROP TABLE IF EXISTS skynet.token_vesting_schedules;
