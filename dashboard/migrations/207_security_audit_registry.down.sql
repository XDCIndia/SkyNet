-- Migration 207 (down): rollback security audit registry + disclosure feed
-- (Issue #665)

DROP TABLE IF EXISTS skynet.security_disclosures;
DROP TABLE IF EXISTS skynet.security_audits;
