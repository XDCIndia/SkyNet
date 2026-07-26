-- Migration 171 (down): drop the masternode lifecycle tracker (Issue #743).

DROP TABLE IF EXISTS skynet.masternode_lifecycle;
