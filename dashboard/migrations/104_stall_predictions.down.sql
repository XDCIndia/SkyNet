-- Migration 104 (down): drop skynet.stall_predictions (#478).

DROP TABLE IF EXISTS skynet.stall_predictions;
