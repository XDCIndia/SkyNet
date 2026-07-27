-- Migration 200 (down): network fee/revenue economics + price overlay (issue #674).

DROP TABLE IF EXISTS skynet.network_economics_daily;
DROP TABLE IF EXISTS skynet.xdc_price_daily;
