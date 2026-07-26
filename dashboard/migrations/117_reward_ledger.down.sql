-- Migration 117 (down): drop operator reward ledger storage (Epic #477).

DROP TABLE IF EXISTS skynet.reward_ledger;
