-- Migration #236 — drop dead duplicate columns left behind after schema reshuffles
-- node_metrics: keep consensus_epoch / consensus_round, drop epoch_number / round_number
-- alert_rules:  keep condition_type, drop rule_type
--
-- NOTE: v_current_consensus view references epoch_number / round_number from node_metrics,
-- so we must drop and recreate it using the canonical column names.

-- Backfill any lingering data on the canonical column before dropping the legacy one
UPDATE skynet.node_metrics
   SET consensus_epoch = COALESCE(consensus_epoch, epoch_number),
       consensus_round = COALESCE(consensus_round, round_number)
 WHERE (consensus_epoch IS NULL AND epoch_number IS NOT NULL)
    OR (consensus_round IS NULL AND round_number IS NOT NULL);

-- Drop the view that references the dead columns so we can drop the columns cleanly
DROP VIEW IF EXISTS skynet.v_current_consensus;

-- Drop the dead columns
ALTER TABLE skynet.node_metrics DROP COLUMN IF EXISTS epoch_number;
ALTER TABLE skynet.node_metrics DROP COLUMN IF EXISTS round_number;
ALTER TABLE skynet.alert_rules  DROP COLUMN IF EXISTS rule_type;

-- Recreate the view using the canonical column names
CREATE OR REPLACE VIEW skynet.v_current_consensus AS
 SELECT block_height,
    consensus_epoch AS epoch_number,
    consensus_round AS round_number,
    qc_valid,
    qc_signatures,
    qc_threshold,
    vote_count,
    vote_participation_percent,
    gap_block_detected,
    block_producer,
    expected_block_producer,
    collected_at
   FROM skynet.node_metrics nm
  WHERE (collected_at = ( SELECT max(node_metrics.collected_at) AS max
           FROM skynet.node_metrics
          WHERE (node_metrics.block_height IS NOT NULL)));
