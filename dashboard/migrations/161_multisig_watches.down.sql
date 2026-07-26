-- Migration 161 (down): drop the multisig watch tables (Issue #760).
-- Alert rows already fired with rule_type 'multisig_stale_tx' /
-- 'signer_inactive' are kept as history.

DROP TABLE IF EXISTS skynet.multisig_signers;
DROP TABLE IF EXISTS skynet.multisig_queued_txs;
DROP TABLE IF EXISTS skynet.multisig_watches;
