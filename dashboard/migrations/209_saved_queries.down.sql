-- Migration 209 (down): roll back custom query builder saved views
-- (Issue #632). Drops the saved_queries table; public share links die with it.

DROP TABLE IF EXISTS skynet.saved_queries;
