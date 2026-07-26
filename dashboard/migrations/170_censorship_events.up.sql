-- Migration 170 (up): masternode tx-ordering fairness + proposer censorship
-- events (#739).
--
-- lib/censorship-detector.ts samples recent blocks (eth_getBlockByNumber with
-- full transactions) plus the live txpool and records three evidence types
-- here, attributed to the block proposer:
--
--   ordering_deviation — actual inclusion order deviates from the expected
--                        fee-descending order (inversion count over threshold)
--   self_insertion     — proposer included its own transaction ahead of
--                        higher-fee transactions
--   censorship         — a pending transaction was skipped across N
--                        consecutive blocks by the same proposer while
--                        lower-fee transactions were included
--
-- The unique constraint makes rescans idempotent: one row per
-- (masternode, block_number, event_type, tx_hash). Block-level events
-- (ordering_deviation) store tx_hash = '' so they fit the same key.

CREATE TABLE IF NOT EXISTS skynet.censorship_events (
    id BIGSERIAL PRIMARY KEY,
    masternode VARCHAR(42) NOT NULL,
    block_number BIGINT NOT NULL,
    event_type VARCHAR(20) NOT NULL
        CHECK (event_type IN ('ordering_deviation', 'self_insertion', 'censorship')),
    tx_hash VARCHAR(66) NOT NULL DEFAULT '',
    severity VARCHAR(10) NOT NULL DEFAULT 'warning'
        CHECK (severity IN ('critical', 'warning', 'info')),
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    detected_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    -- Idempotent inserts: the same evidence always maps to one row.
    CONSTRAINT censorship_events_unique
        UNIQUE (masternode, block_number, event_type, tx_hash)
);

-- Masternode detail view: recent events for one validator.
CREATE INDEX IF NOT EXISTS idx_censorship_events_masternode
ON skynet.censorship_events(masternode, detected_at DESC);

-- Per-height lookups / explorer-style cross-referencing.
CREATE INDEX IF NOT EXISTS idx_censorship_events_block
ON skynet.censorship_events(block_number);

-- Retention sweeps / newest-first listing.
CREATE INDEX IF NOT EXISTS idx_censorship_events_detected
ON skynet.censorship_events(detected_at DESC);

COMMENT ON TABLE skynet.censorship_events IS 'Tx-ordering fairness + proposer censorship evidence per masternode (issue #739)';
COMMENT ON COLUMN skynet.censorship_events.masternode IS 'Block proposer the evidence is attributed to (lowercase 0x form)';
COMMENT ON COLUMN skynet.censorship_events.event_type IS 'ordering_deviation | self_insertion | censorship';
COMMENT ON COLUMN skynet.censorship_events.tx_hash IS 'Offending/skipped transaction hash, empty string for block-level events';
COMMENT ON COLUMN skynet.censorship_events.details IS 'Detector evidence payload (inversions, fairness score, skip counts, …)';
