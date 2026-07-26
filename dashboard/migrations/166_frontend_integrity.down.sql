-- Issue #761: rollback — drop the frontend integrity watchlist.
-- Alert rows already fired with rule_type 'frontend_dns_change' /
-- 'frontend_tls_change' / 'frontend_content_change' are kept (history).
DROP TABLE IF EXISTS skynet.frontend_integrity_monitors;
