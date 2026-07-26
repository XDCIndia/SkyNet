-- Migration 145 (up): masternode equivocation (duplicate-signing) events (#736).
--
-- Detects the XDPoS safety violation of one masternode sealing two different
-- blocks at the same height. SkyNet fleet nodes each report block_height /
-- block_hash / block_producer / round_number into skynet.node_metrics
-- (migrations 003, 004); when two reports at the same height attribute
-- different hashes to the same producer, the producer equivocated.
-- lib/equivocation-detector.ts scans node_metrics and persists one row per
-- (masternode, block_number, hash pair) here; the unique constraint makes the
-- scan idempotent so re-scans and replays never duplicate events.

CREATE TABLE IF NOT EXISTS skynet.equivocation_events (
    id BIGSERIAL PRIMARY KEY,
    masternode VARCHAR(42) NOT NULL,
    block_number BIGINT NOT NULL,
    round_number INT,
    block_hash_a VARCHAR(66) NOT NULL,
    block_hash_b VARCHAR(66) NOT NULL,
    severity VARCHAR(10) NOT NULL DEFAULT 'critical'
        CHECK (severity IN ('critical', 'warning', 'info')),
    detected_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    -- Idempotent inserts: hash pair stored in sorted order, so the same
    -- equivocation always maps to one row regardless of observation order.
    CONSTRAINT equivocation_events_unique
        UNIQUE (masternode, block_number, block_hash_a, block_hash_b)
);

-- Masternode detail view: recent events for one validator.
CREATE INDEX IF NOT EXISTS idx_equivocation_events_masternode
ON skynet.equivocation_events(masternode, detected_at DESC);

-- Per-height lookups / explorer-style cross-referencing.
CREATE INDEX IF NOT EXISTS idx_equivocation_events_block
ON skynet.equivocation_events(block_number);

-- Retention sweeps / newest-first listing.
CREATE INDEX IF NOT EXISTS idx_equivocation_events_detected
ON skynet.equivocation_events(detected_at DESC);

COMMENT ON TABLE skynet.equivocation_events IS 'Duplicate-signing (equivocation) evidence per masternode (issue #736)';
COMMENT ON COLUMN skynet.equivocation_events.masternode IS 'Producer that sealed both conflicting blocks (lowercase 0x form)';
COMMENT ON COLUMN skynet.equivocation_events.block_hash_a IS 'First conflicting block hash (pair stored in sorted order)';
COMMENT ON COLUMN skynet.equivocation_events.block_hash_b IS 'Second conflicting block hash';
