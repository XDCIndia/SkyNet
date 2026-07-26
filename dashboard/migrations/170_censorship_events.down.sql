-- Migration 170 (down): drop tx-ordering fairness + proposer censorship events (#739).

DROP TABLE IF EXISTS skynet.censorship_events;
