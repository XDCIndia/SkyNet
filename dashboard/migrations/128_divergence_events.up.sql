-- Issue #367: Missing divergence_events Table
-- Creates the table required by lib/fork-detector.ts (network fork
-- detection, issues #679/#452). The SQL previously lived only in the
-- repo-root migrations/005_add_divergence_events.sql (removed in #453),
-- which the dashboard migration runner (lib/db/migrate.ts) never applies —
-- so fork-event persistence failed with "relation does not exist". The
-- repo-root file also lacked the UNIQUE(block_number, detected_at)
-- constraint that persistDivergenceEvent()'s ON CONFLICT clause needs.
-- gen_random_uuid() needs pgcrypto on Postgres < 13 (already created by 121,
-- kept here so this migration is self-contained).
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS skynet.divergence_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    block_number BIGINT NOT NULL,
    severity VARCHAR(20) NOT NULL CHECK (severity IN ('critical', 'warning', 'info')),
    affected_clients TEXT[] NOT NULL,
    expected_hash VARCHAR(66),
    divergent_hashes JSONB NOT NULL DEFAULT '{}',
    detected_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    resolved_at TIMESTAMP WITH TIME ZONE,
    resolution_notes TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- ON CONFLICT (block_number, detected_at) in fork-detector.ts requires a
-- matching unique constraint. Added separately (and guarded) so this
-- migration also repairs databases where the table was created manually
-- from the repo-root migrations/005_add_divergence_events.sql, which
-- omitted the constraint.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'divergence_events_block_detected_unique'
          AND conrelid = 'skynet.divergence_events'::regclass
    ) THEN
        ALTER TABLE skynet.divergence_events
            ADD CONSTRAINT divergence_events_block_detected_unique
            UNIQUE (block_number, detected_at);
    END IF;
END $$;

-- Indexes for efficient querying
CREATE INDEX IF NOT EXISTS idx_divergence_events_block
ON skynet.divergence_events(block_number);

CREATE INDEX IF NOT EXISTS idx_divergence_events_detected
ON skynet.divergence_events(detected_at DESC);

CREATE INDEX IF NOT EXISTS idx_divergence_events_severity
ON skynet.divergence_events(severity);

CREATE INDEX IF NOT EXISTS idx_divergence_events_unresolved
ON skynet.divergence_events(resolved_at) WHERE resolved_at IS NULL;

COMMENT ON TABLE skynet.divergence_events IS 'Stores network consensus fork detection events';
COMMENT ON COLUMN skynet.divergence_events.block_number IS 'Block number where divergence was detected';
COMMENT ON COLUMN skynet.divergence_events.severity IS 'Alert severity: critical, warning, or info';
COMMENT ON COLUMN skynet.divergence_events.expected_hash IS 'Hash reported by majority of nodes';
COMMENT ON COLUMN skynet.divergence_events.divergent_hashes IS 'JSON map of hash to endpoint names reporting that hash';
