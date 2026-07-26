-- Migration 112 (down): drop skynet.share_links (issue #500).

DROP TABLE IF EXISTS skynet.share_links;
