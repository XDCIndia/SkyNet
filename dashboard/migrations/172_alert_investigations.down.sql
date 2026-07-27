-- Migration 172 (down): rollback autonomous alert-investigation agent (#746).

DROP TABLE IF EXISTS skynet.alert_investigations;
