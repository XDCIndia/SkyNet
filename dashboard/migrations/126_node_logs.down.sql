-- Migration 126 (down): drop skynet.node_logs (Issue #369).

DROP TABLE IF EXISTS skynet.node_logs;
