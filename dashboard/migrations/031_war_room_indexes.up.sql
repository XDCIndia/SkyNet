-- War Room: fast recent-QC lookups for the vote matrix
CREATE INDEX IF NOT EXISTS idx_qc_metrics_block_valid
  ON skynet.qc_metrics(block_number DESC, qc_valid);

-- War Room: per-epoch validator leaderboard lookups
CREATE INDEX IF NOT EXISTS idx_validator_perf_epoch_score
  ON skynet.validator_performance(epoch_number, overall_score DESC);

-- War Room: fork incident lookups
CREATE INDEX IF NOT EXISTS idx_incidents_type_detected
  ON skynet.incidents(type, detected_at DESC);
