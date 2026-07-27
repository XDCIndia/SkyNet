-- Migration 187 (down): rollback threat-intel matches (Issue #687)

DROP TABLE IF EXISTS skynet.threat_intel_matches;
