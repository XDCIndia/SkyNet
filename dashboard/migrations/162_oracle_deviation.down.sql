-- Migration 162 (down): drop oracle / price-feed deviation tables (#753).

DROP TABLE IF EXISTS skynet.price_deviation_history;
DROP TABLE IF EXISTS skynet.price_feed_sources;
