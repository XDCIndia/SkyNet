-- Migration 150 (down): drop masternode identity registry + stake history
-- (Issue #698).

DROP TABLE IF EXISTS skynet.masternode_stake_history;
DROP TABLE IF EXISTS skynet.masternode_identities;
