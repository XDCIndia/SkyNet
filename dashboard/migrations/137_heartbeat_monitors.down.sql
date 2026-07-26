-- Migration 137 (down): drop heartbeat / dead-man's-switch monitors (#694).

DROP TABLE IF EXISTS skynet.heartbeat_monitors;
