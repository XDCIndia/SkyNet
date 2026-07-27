-- Migration 172 (down): drop outbound event subscriptions (issue #755).

DROP TABLE IF EXISTS skynet.event_subscriptions;
