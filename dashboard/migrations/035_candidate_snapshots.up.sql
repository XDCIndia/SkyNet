-- Standby → Masternode Promotion Tracker (#472)
-- Per-epoch snapshot of every governance-contract candidate ranked by staked
-- votes, with the top-108 cutoff. Chain-reads only — no agent dependency.

CREATE TABLE IF NOT EXISTS skynet.candidate_snapshots (
  id BIGSERIAL PRIMARY KEY,
  network VARCHAR(20) NOT NULL DEFAULT 'mainnet',
  epoch INT NOT NULL,
  address VARCHAR(42) NOT NULL,
  owner VARCHAR(42),
  votes_xdc NUMERIC(30,6) NOT NULL DEFAULT 0,
  rank INT NOT NULL,
  is_in_top108 BOOLEAN NOT NULL DEFAULT false,
  status VARCHAR(10) NOT NULL,               -- active | standby | penalized
  cutoff_votes_xdc NUMERIC(30,6),            -- votes of rank 108 at this snapshot
  snapshot_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (network, epoch, address)
);

CREATE INDEX IF NOT EXISTS idx_candidate_snapshots_addr
  ON skynet.candidate_snapshots (address, epoch DESC);

CREATE INDEX IF NOT EXISTS idx_candidate_snapshots_epoch_rank
  ON skynet.candidate_snapshots (network, epoch DESC, rank);
