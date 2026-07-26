-- Migration 168 (down): drop developer activity snapshots (issue #757).

DROP TABLE IF EXISTS skynet.developer_activity_snapshots;
