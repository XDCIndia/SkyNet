-- Issue #699 rollback: drop host I/O & bandwidth metric columns.
ALTER TABLE skynet.node_metrics
  DROP COLUMN IF EXISTS disk_read_bps,
  DROP COLUMN IF EXISTS disk_write_bps,
  DROP COLUMN IF EXISTS disk_iops,
  DROP COLUMN IF EXISTS net_rx_bps,
  DROP COLUMN IF EXISTS net_tx_bps;
