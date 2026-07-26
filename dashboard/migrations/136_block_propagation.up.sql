-- Migration 136 (up): per-node block propagation latency (#750).
--
-- Measures block-seal-to-import delay per node: when a fleet node reports a
-- new block over the ethstats WS, the ingest path (lib/ethstats-ingest.ts,
-- upsertEthstatsNode with recordPropagation) writes one row per
-- (node, chain, block) with the delay between the block's sealed timestamp
-- and the moment this server received the node's report. The
-- /api/v1/network/propagation route aggregates these rows into the
-- nodes × recent-blocks matrix rendered by the PropagationHeatmap component.
--
-- Why a dedicated table instead of reusing node_metrics: node_metrics rows
-- are deduplicated (full-duplicate suppression, #517) and mix block/stats/
-- latency events, so per-block per-node receive times are not guaranteed to
-- exist there. This table is append-once per (node_id, chain_id,
-- block_number) — replays and late duplicate reports never move the first
-- observed import time.
-- gen_random_uuid() needs pgcrypto on Postgres < 13 (already created by 121,
-- kept here so this migration is self-contained).
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS skynet.block_propagation (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    node_id UUID NOT NULL REFERENCES skynet.nodes(id) ON DELETE CASCADE,
    chain_id INT NOT NULL,
    block_number BIGINT NOT NULL,
    block_hash VARCHAR(66) NOT NULL,
    sealed_at TIMESTAMP WITH TIME ZONE NOT NULL,
    received_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    propagation_ms INT NOT NULL CHECK (propagation_ms >= 0),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    -- First report wins: ON CONFLICT DO NOTHING in the ingest path relies on
    -- this constraint so replays never overwrite the earliest import time.
    UNIQUE (node_id, chain_id, block_number)
);

-- Heatmap query: latest N distinct blocks per chain, then per-node cells.
CREATE INDEX IF NOT EXISTS idx_block_propagation_chain_block
ON skynet.block_propagation(chain_id, block_number DESC);

-- Retention sweeps / time-windowed aggregates.
CREATE INDEX IF NOT EXISTS idx_block_propagation_received
ON skynet.block_propagation(received_at DESC);

COMMENT ON TABLE skynet.block_propagation IS 'Per-node block-seal-to-import latency (issue #750)';
COMMENT ON COLUMN skynet.block_propagation.node_id IS 'Node that imported the block (skynet.nodes)';
COMMENT ON COLUMN skynet.block_propagation.sealed_at IS 'Block timestamp reported by the node (seal time)';
COMMENT ON COLUMN skynet.block_propagation.received_at IS 'Server wall-clock time when the node reported the block';
COMMENT ON COLUMN skynet.block_propagation.propagation_ms IS 'received_at - sealed_at in ms, clamped >= 0';
