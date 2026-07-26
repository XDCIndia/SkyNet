-- Migration 118 (down): drop the broadcasts table.

DROP TABLE IF EXISTS skynet.broadcasts;

DELETE FROM skynet.migrations WHERE name = '118_broadcasts';
