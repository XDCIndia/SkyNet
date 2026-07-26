-- Migration 144 (down): drop the bridge watches config table.
-- Alert rows already fired with rule_type 'bridge_invariant' are kept —
-- they are history, not config.

DROP TABLE IF EXISTS skynet.bridge_watches;
