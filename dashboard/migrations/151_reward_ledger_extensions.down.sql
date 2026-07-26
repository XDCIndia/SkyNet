-- Migration 151 (down): reward ledger extensions (Epic #477).
-- Alert rows already fired with rule_type 'reward_shortfall' are kept —
-- dropping the shortfall history does not rewrite alert history.

DROP TABLE IF EXISTS skynet.reward_shortfalls;

ALTER TABLE skynet.reward_ledger
  DROP COLUMN IF EXISTS expected_wei;
