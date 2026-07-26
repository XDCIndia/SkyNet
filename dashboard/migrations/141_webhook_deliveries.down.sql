-- Migration 141 (down): drop the durable webhook delivery queue (issue #727).

DROP TABLE IF EXISTS skynet.webhook_deliveries;
