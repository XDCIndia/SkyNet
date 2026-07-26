-- Migration 136 (down): drop per-node block propagation latency (#750).

DROP TABLE IF EXISTS skynet.block_propagation;
