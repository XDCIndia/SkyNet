-- Migration 156 (down): drop status page subscribers (issue #642).

DROP TABLE IF EXISTS skynet.status_subscribers;
