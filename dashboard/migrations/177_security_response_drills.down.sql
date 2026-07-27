-- Migration 177 (down): Security-response drill mode (Issue #742)
-- Drops the drill registry; audit history of rehearsals goes with it.

DROP TABLE IF EXISTS skynet.security_response_drills;
