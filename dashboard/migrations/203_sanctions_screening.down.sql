-- Rollback for issue #669 (migration 203): drop the sanctions screening
-- storage in dependency-safe order.
DROP TABLE IF EXISTS skynet.sanctions_screening_matches;
DROP TABLE IF EXISTS skynet.sanctions_screening_runs;
