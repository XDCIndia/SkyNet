-- Migration 024: Create missing tables for background services and consensus modules
-- Issue: Database schema mismatch audit found 8 missing tables referenced by code
-- Date: 2026-06-08
-- Author: SkyNet Engineering

-- Tables created:
-- 1. container_health      - Container health checker state persistence
-- 2. node_logs             - Container log lines for invalid ancestor detection
-- 3. peers                 - Peer mesh topology and latency tracking
-- 4. divergence_events     - Fork detection persistence (lib/fork-detector.ts)
-- 5. consensus_metrics     - Consensus health metrics JSONB store
-- 6. consensus_health_scores - Overall network health scores
-- 7. masternode_history    - Per-epoch masternode participation tracking
-- 8. masternode_metrics    - Per-masternode performance metrics
-- 9. masternode_scores     - Calculated masternode scores and tiers

-- Note: metrics_history is intentionally NOT created here.
-- unified-telemetry.ts has been updated to write to node_metrics instead.

BEGIN;

-- ─────────────────────────────────────────────────────────────────────────────
-- Table 1: container_health
-- Used by: services/health-checker.ts
-- Purpose: Persist container health status (Docker/containerd) per node
-- Unique constraint required for: ON CONFLICT (node_id)
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS skynet.container_health (
    node_id         UUID PRIMARY KEY REFERENCES skynet.nodes(id) ON DELETE CASCADE,
    container_name  VARCHAR(255),
    health_status   VARCHAR(50) DEFAULT 'unknown' CHECK (health_status IN ('healthy', 'unhealthy', 'starting', 'unknown')),
    fail_streak     INT DEFAULT 0,
    checked_at      TIMESTAMPTZ DEFAULT NOW(),
    previous_status VARCHAR(50) DEFAULT NULL,
    created_at      TIMESTAMPTZ DEFAULT NOW(),
    updated_at      TIMESTAMPTZ DEFAULT NOW()
);

COMMENT ON TABLE skynet.container_health IS 'Container health status from SkyOne agents. One row per node.';

-- ─────────────────────────────────────────────────────────────────────────────
-- Table 2: node_logs
-- Used by: services/background-jobs.ts (InvalidAncestorDetector)
-- Purpose: Store container log lines for error pattern detection
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS skynet.node_logs (
    id          BIGSERIAL PRIMARY KEY,
    node_id     UUID REFERENCES skynet.nodes(id) ON DELETE CASCADE,
    log_line    TEXT NOT NULL,
    collected_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_node_logs_node_collected
    ON skynet.node_logs (node_id, collected_at DESC);

COMMENT ON TABLE skynet.node_logs IS 'Container log lines for error pattern detection (invalid ancestor, etc.)';

-- ─────────────────────────────────────────────────────────────────────────────
-- Table 3: peers
-- Used by: services/peer-mesh.ts
-- Purpose: Peer mesh topology - tracks peer connections between fleet nodes
-- Unique constraint required for: ON CONFLICT (node_id, peer_id)
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS skynet.peers (
    id          BIGSERIAL PRIMARY KEY,
    node_id     UUID NOT NULL REFERENCES skynet.nodes(id) ON DELETE CASCADE,
    peer_id     VARCHAR(255) NOT NULL,
    peer_name   VARCHAR(255),
    latency_ms  INT,
    is_trusted  BOOLEAN DEFAULT false,
    is_active   BOOLEAN DEFAULT true,
    created_at  TIMESTAMPTZ DEFAULT NOW(),
    updated_at  TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(node_id, peer_id)
);

CREATE INDEX IF NOT EXISTS idx_peers_node_id
    ON skynet.peers (node_id);

CREATE INDEX IF NOT EXISTS idx_peers_active
    ON skynet.peers (is_active) WHERE is_active = true;

COMMENT ON TABLE skynet.peers IS 'Peer mesh topology - P2P connections between fleet nodes';

-- ─────────────────────────────────────────────────────────────────────────────
-- Table 4: divergence_events
-- Used by: lib/fork-detector.ts
-- Purpose: Persist detected consensus forks across RPC endpoints
-- Unique constraint required for: ON CONFLICT (block_number, detected_at)
-- Note: Different from block_divergence_events (migration 006) which tracks
--       node-to-node divergences from background-jobs.ts
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS skynet.divergence_events (
    id              BIGSERIAL PRIMARY KEY,
    block_number    BIGINT NOT NULL,
    severity        VARCHAR(50) NOT NULL CHECK (severity IN ('critical', 'warning', 'info')),
    affected_clients INT NOT NULL DEFAULT 0,
    expected_hash   VARCHAR(66),
    divergent_hashes JSONB DEFAULT '{}',
    detected_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(block_number, detected_at)
);

CREATE INDEX IF NOT EXISTS idx_divergence_events_block
    ON skynet.divergence_events (block_number DESC);

CREATE INDEX IF NOT EXISTS idx_divergence_events_detected
    ON skynet.divergence_events (detected_at DESC);

COMMENT ON TABLE skynet.divergence_events IS 'Fork detection events from lib/fork-detector.ts. Stores RPC endpoint divergences.';

-- ─────────────────────────────────────────────────────────────────────────────
-- Table 5: consensus_metrics
-- Used by: lib/consensus-scoring.ts
-- Purpose: Store raw XDPoS 2.0 consensus metrics as JSONB
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS skynet.consensus_metrics (
    id          BIGSERIAL PRIMARY KEY,
    network_id  VARCHAR(50) NOT NULL DEFAULT 'mainnet',
    metrics     JSONB NOT NULL DEFAULT '{}',
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_consensus_metrics_network_recorded
    ON skynet.consensus_metrics (network_id, recorded_at DESC);

COMMENT ON TABLE skynet.consensus_metrics IS 'Raw XDPoS 2.0 consensus metrics (epoch, round, participation, etc.)';

-- ─────────────────────────────────────────────────────────────────────────────
-- Table 6: consensus_health_scores
-- Used by: lib/consensus-scoring.ts
-- Purpose: Calculated consensus health scores with component breakdown
-- Unique constraint required for: ON CONFLICT (network_id, recorded_at)
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS skynet.consensus_health_scores (
    id                      BIGSERIAL PRIMARY KEY,
    network_id              VARCHAR(50) NOT NULL DEFAULT 'mainnet',
    overall_score           DECIMAL(5,2) CHECK (overall_score >= 0 AND overall_score <= 100),
    epoch_participation_score DECIMAL(5,2) CHECK (epoch_participation_score >= 0 AND epoch_participation_score <= 100),
    vote_propagation_score  DECIMAL(5,2) CHECK (vote_propagation_score >= 0 AND vote_propagation_score <= 100),
    masternode_stability_score DECIMAL(5,2) CHECK (masternode_stability_score >= 0 AND masternode_stability_score <= 100),
    details                 JSONB DEFAULT '{}',
    recorded_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(network_id, recorded_at)
);

CREATE INDEX IF NOT EXISTS idx_consensus_health_network_recorded
    ON skynet.consensus_health_scores (network_id, recorded_at DESC);

COMMENT ON TABLE skynet.consensus_health_scores IS 'Calculated XDPoS 2.0 consensus health scores with component breakdown';

-- ─────────────────────────────────────────────────────────────────────────────
-- Table 7: masternode_history
-- Used by: lib/consensus-scoring.ts (calculateMasternodeStabilityScore)
-- Purpose: Track masternode set changes per epoch for stability scoring
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS skynet.masternode_history (
    id          BIGSERIAL PRIMARY KEY,
    epoch       INT NOT NULL,
    network_id  VARCHAR(50) NOT NULL DEFAULT 'mainnet',
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_masternode_history_epoch_network
    ON skynet.masternode_history (epoch, network_id);

CREATE INDEX IF NOT EXISTS idx_masternode_history_recorded
    ON skynet.masternode_history (recorded_at DESC);

COMMENT ON TABLE skynet.masternode_history IS 'Per-epoch masternode set snapshot for stability tracking';

-- ─────────────────────────────────────────────────────────────────────────────
-- Table 8: masternode_metrics
-- Used by: lib/consensus-scoring.ts (getMasternodeMetrics)
-- Purpose: Per-masternode performance metrics per epoch
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS skynet.masternode_metrics (
    id                  BIGSERIAL PRIMARY KEY,
    address             VARCHAR(42) NOT NULL,
    epoch               INT NOT NULL,
    network_id          VARCHAR(50) NOT NULL DEFAULT 'mainnet',
    uptime_percentage   DECIMAL(5,2) DEFAULT 100.00,
    blocks_signed       INT DEFAULT 0,
    block_opportunities INT DEFAULT 0,
    avg_vote_latency_ms INT DEFAULT 0,
    qc_participation_rate DECIMAL(5,2) DEFAULT 1.00,
    avg_peer_count      INT DEFAULT 0,
    recorded_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_masternode_metrics_address_epoch
    ON skynet.masternode_metrics (address, epoch, network_id);

CREATE INDEX IF NOT EXISTS idx_masternode_metrics_recorded
    ON skynet.masternode_metrics (recorded_at DESC);

COMMENT ON TABLE skynet.masternode_metrics IS 'Per-masternode performance metrics (uptime, blocks signed, vote latency, etc.)';

-- ─────────────────────────────────────────────────────────────────────────────
-- Table 9: masternode_scores
-- Used by: lib/consensus-scoring.ts (getMasternodeLeaderboard)
-- Purpose: Calculated masternode scores with tier assignments
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS skynet.masternode_scores (
    id                  BIGSERIAL PRIMARY KEY,
    address             VARCHAR(42) NOT NULL,
    epoch               INT NOT NULL,
    network_id          VARCHAR(50) NOT NULL DEFAULT 'mainnet',
    total_score         DECIMAL(5,2) DEFAULT 0.00,
    tier                VARCHAR(20) DEFAULT 'needs-improvement' CHECK (tier IN ('gold', 'silver', 'bronze', 'needs-improvement')),
    uptime              DECIMAL(5,2) DEFAULT 0.00,
    block_production    DECIMAL(5,2) DEFAULT 0.00,
    vote_latency        DECIMAL(5,2) DEFAULT 0.00,
    qc_participation    DECIMAL(5,2) DEFAULT 0.00,
    peer_connectivity   DECIMAL(5,2) DEFAULT 0.00,
    recorded_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_masternode_scores_epoch_network
    ON skynet.masternode_scores (epoch, network_id, total_score DESC);

CREATE INDEX IF NOT EXISTS idx_masternode_scores_address
    ON skynet.masternode_scores (address, epoch);

COMMENT ON TABLE skynet.masternode_scores IS 'Calculated masternode scores with tier assignments for leaderboard';

COMMIT;

-- Verification queries (run manually after migration):
-- SELECT table_name FROM information_schema.tables WHERE table_schema = 'skynet' AND table_name IN ('container_health', 'node_logs', 'peers', 'divergence_events', 'consensus_metrics', 'consensus_health_scores', 'masternode_history', 'masternode_metrics', 'masternode_scores');
-- 
-- SELECT COUNT(*) as table_count FROM information_schema.tables WHERE table_schema = 'skynet';
-- Should show 9 new tables (from 24 to 33)
