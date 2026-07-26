-- Migration 114 (down): restore alerts.node_name to VARCHAR(100).
-- NOTE: fails if any alert references a node name longer than 100 chars.

ALTER TABLE skynet.alerts ALTER COLUMN node_name TYPE VARCHAR(100);
