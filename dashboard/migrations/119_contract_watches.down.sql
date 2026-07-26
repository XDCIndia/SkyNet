-- Migration 119 (down): drop the contract watches config table.
-- Alert rows already fired with rule_type 'contract_event' are kept —
-- they are history, not config.

DROP TABLE IF EXISTS skynet.contract_watches;
