-- Migration 105 (down): drop penalty / slashing radar storage (Issue #471).

DROP TABLE IF EXISTS skynet.penalty_events;
