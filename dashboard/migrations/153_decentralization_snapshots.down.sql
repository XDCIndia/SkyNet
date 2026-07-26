-- Migration 153 (down): drop the decentralization index snapshot table (issue #434).

DROP TABLE IF EXISTS skynet.decentralization_snapshots;
