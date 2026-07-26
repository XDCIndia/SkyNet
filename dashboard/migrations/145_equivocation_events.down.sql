-- Migration 145 (down): drop masternode equivocation events (#736).

DROP TABLE IF EXISTS skynet.equivocation_events;
