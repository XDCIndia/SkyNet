-- Migration 187 (down): drop tx impact simulation previews (#688).

DROP TABLE IF EXISTS skynet.alert_tx_simulations;
