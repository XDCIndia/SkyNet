-- Migration 195 (down): drop peer-chain fundamentals comparables (issue #678).

DROP TABLE IF EXISTS skynet.peer_chain_fundamentals;
