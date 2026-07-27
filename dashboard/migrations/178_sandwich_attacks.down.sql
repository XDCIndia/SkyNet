-- Migration 175 (down): drop sandwich-attack heuristic detection evidence (#744).

DROP TABLE IF EXISTS skynet.sandwich_attacks;
