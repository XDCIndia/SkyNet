-- Migration 165 (up): active/passive failover-pair monitoring for masternode
-- operators (Issue #737).
--
-- Many operators run an informal primary + standby pair under a single
-- masternode identity for high availability. SkyNet had no concept of such
-- pairs, so it could neither warn when both nodes sign concurrently (the
-- direct precursor to double-signing, see #736) nor measure how well
-- failovers actually work.
--
-- skynet.failover_pairs is the pairing registry: one row per masternode
-- identity declaring the primary and standby node (ethstats node names from
-- skynet.nodes.name). `monitor_state` is a JSONB cursor maintained by
-- lib/failover-monitor.ts across scans (active node, per-node last-signed
-- timestamps, current signing runs, ongoing-overlap marker) so detection is
-- stateful without a separate samples table.
--
-- skynet.failover_events records both detected failovers (primary stops
-- signing, standby starts — with a time-to-recover value) and concurrent-
-- signing overlaps. Two partial unique indexes make the scan idempotent:
-- one overlap episode and one failover transition each map to exactly one
-- row regardless of how often the scan re-runs.

CREATE TABLE IF NOT EXISTS skynet.failover_pairs (
    id BIGSERIAL PRIMARY KEY,
    -- Masternode coinbase the pair serves (lowercase 0x form). One pair per
    -- masternode identity.
    masternode VARCHAR(42) NOT NULL UNIQUE,
    -- Ethstats node names (skynet.nodes.name) of the two paired nodes.
    primary_node TEXT NOT NULL,
    standby_node TEXT NOT NULL,
    -- Free-form operator label (team, DC, ...), display only.
    label TEXT,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    -- Window (seconds) within which signing by both nodes counts as
    -- concurrent. Also bounds how stale a node report may be before the
    -- node counts as not signing.
    detection_window_secs INT NOT NULL DEFAULT 120
        CHECK (detection_window_secs >= 10 AND detection_window_secs <= 3600),
    -- JSONB scan cursor owned by lib/failover-monitor.ts (activeNode,
    -- per-node lastSignedAt/lastSeenSigning/runStart, concurrentSince).
    monitor_state JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT failover_pairs_distinct_nodes CHECK (primary_node <> standby_node)
);

COMMENT ON TABLE skynet.failover_pairs IS 'Operator-declared primary/standby node pairs per masternode identity (issue #737)';
COMMENT ON COLUMN skynet.failover_pairs.monitor_state IS 'JSONB scan cursor maintained by lib/failover-monitor.ts; not operator-editable';

CREATE TABLE IF NOT EXISTS skynet.failover_events (
    id BIGSERIAL PRIMARY KEY,
    pair_id BIGINT NOT NULL REFERENCES skynet.failover_pairs(id) ON DELETE CASCADE,
    masternode VARCHAR(42) NOT NULL,
    event_type VARCHAR(20) NOT NULL
        CHECK (event_type IN ('failover', 'concurrent_signing')),
    -- Failover direction (NULL for concurrent_signing events).
    from_node TEXT,
    to_node TEXT,
    -- TTR inputs: when the previous signer was last seen signing and when
    -- the new signer's current signing run began.
    from_last_signed_at TIMESTAMPTZ,
    to_first_signed_at TIMESTAMPTZ,
    -- Time-to-recover in seconds (failover events only; NULL for overlaps
    -- and when the previous signer's last-signed time is unknown).
    ttr_seconds NUMERIC(10,1),
    -- Start of the overlap episode (concurrent_signing events only) —
    -- the later of the two nodes' current signing-run starts.
    overlap_started_at TIMESTAMPTZ,
    detected_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Idempotency: one row per overlap episode / per failover transition.
CREATE UNIQUE INDEX IF NOT EXISTS failover_events_concurrent_unique
    ON skynet.failover_events (pair_id, overlap_started_at)
    WHERE event_type = 'concurrent_signing';

CREATE UNIQUE INDEX IF NOT EXISTS failover_events_failover_unique
    ON skynet.failover_events (pair_id, from_node, to_node, to_first_signed_at)
    WHERE event_type = 'failover';

-- Failover history per masternode, newest first.
CREATE INDEX IF NOT EXISTS idx_failover_events_masternode
    ON skynet.failover_events (masternode, detected_at DESC);

CREATE INDEX IF NOT EXISTS idx_failover_events_pair
    ON skynet.failover_events (pair_id, detected_at DESC);

COMMENT ON TABLE skynet.failover_events IS 'Failover transitions (with time-to-recover) and concurrent-signing overlaps for watched pairs (issue #737)';
COMMENT ON COLUMN skynet.failover_events.ttr_seconds IS 'Seconds from the previous signer''s last observed signature to the new signer''s first; 0 when the overlap covered the gap';
