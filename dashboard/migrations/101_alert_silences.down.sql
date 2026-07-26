-- Migration 101 (down): drop alert silences (Issue #496).

DROP TABLE IF EXISTS skynet.alert_silences;
