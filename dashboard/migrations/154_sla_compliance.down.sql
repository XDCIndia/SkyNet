-- Migration 154 (down): drop SLA & Compliance Reporting Suite tables (#435).

DROP TABLE IF EXISTS skynet.sla_reports;
DROP TABLE IF EXISTS skynet.sla_breaches;
DROP TABLE IF EXISTS skynet.sla_definitions;
