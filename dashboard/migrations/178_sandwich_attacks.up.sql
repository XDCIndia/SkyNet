-- Migration 175 (up): sandwich-attack heuristic detection evidence (#744).
--
-- lib/sandwich-detector.ts scans trailing blocks for Uniswap-V2-style router
-- swap calldata and flags the classic MEV sandwich pattern inside one block:
-- an attacker's same-direction leg ahead of a victim swap and the attacker's
-- opposite-direction leg behind it. Each finding is stored here with a 0–100
-- heuristic confidence score (structural bracket + gas-price signals).
--
-- The unique constraint makes rescans idempotent: one row per
-- (block_number, frontrun, victim, backrun) tuple. Victim senders that
-- could not be parsed store victim = '' so they fit the same key.

CREATE TABLE IF NOT EXISTS skynet.sandwich_attacks (
    id BIGSERIAL PRIMARY KEY,
    attacker VARCHAR(42) NOT NULL,
    victim VARCHAR(42) NOT NULL DEFAULT '',
    block_number BIGINT NOT NULL,
    frontrun_tx_hash VARCHAR(66) NOT NULL,
    victim_tx_hash VARCHAR(66) NOT NULL,
    backrun_tx_hash VARCHAR(66) NOT NULL,
    pair_key VARCHAR(90) NOT NULL,
    confidence INTEGER NOT NULL DEFAULT 0
        CHECK (confidence BETWEEN 0 AND 100),
    severity VARCHAR(10) NOT NULL DEFAULT 'warning'
        CHECK (severity IN ('critical', 'warning')),
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    detected_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    -- Idempotent inserts: the same evidence always maps to one row.
    CONSTRAINT sandwich_attacks_unique
        UNIQUE (block_number, frontrun_tx_hash, victim_tx_hash, backrun_tx_hash)
);

-- Attacker detail view: recent findings for one address.
CREATE INDEX IF NOT EXISTS idx_sandwich_attacks_attacker
ON skynet.sandwich_attacks(attacker, detected_at DESC);

-- Per-height lookups / explorer-style cross-referencing.
CREATE INDEX IF NOT EXISTS idx_sandwich_attacks_block
ON skynet.sandwich_attacks(block_number);

-- Retention sweeps / newest-first listing.
CREATE INDEX IF NOT EXISTS idx_sandwich_attacks_detected
ON skynet.sandwich_attacks(detected_at DESC);

COMMENT ON TABLE skynet.sandwich_attacks IS 'Sandwich-attack heuristic evidence on XDC DEX swaps (issue #744)';
COMMENT ON COLUMN skynet.sandwich_attacks.attacker IS 'Sender of both bracket legs (lowercase 0x form)';
COMMENT ON COLUMN skynet.sandwich_attacks.victim IS 'Sender of the bracketed swap, empty string when unparseable';
COMMENT ON COLUMN skynet.sandwich_attacks.pair_key IS 'Canonical unordered pair key: the two swap-path endpoint addresses, sorted, joined with |';
COMMENT ON COLUMN skynet.sandwich_attacks.confidence IS 'Heuristic confidence 0-100 (structural bracket + gas-price signals)';
COMMENT ON COLUMN skynet.sandwich_attacks.details IS 'Detector evidence payload (tokens, direction, gas prices, positions, …)';
