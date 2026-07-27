-- Migration 183 (down): drop the security posture snapshot history (#706).

DROP TABLE IF EXISTS skynet.network_security_posture;
