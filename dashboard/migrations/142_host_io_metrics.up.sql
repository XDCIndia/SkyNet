-- Issue #699: host I/O & bandwidth metrics from the gopsutil-based Agent v2.
--
-- The agent (agent/main.go) samples disk and network counters via gopsutil
-- and reports per-interval rates in its heartbeat payload. These columns
-- persist those rates so the dashboard can render per-node host metric
-- charts (bandwidth in/out, disk throughput, disk IOPS) over time.
ALTER TABLE skynet.node_metrics
  ADD COLUMN IF NOT EXISTS disk_read_bps  double precision,
  ADD COLUMN IF NOT EXISTS disk_write_bps double precision,
  ADD COLUMN IF NOT EXISTS disk_iops      real,
  ADD COLUMN IF NOT EXISTS net_rx_bps     double precision,
  ADD COLUMN IF NOT EXISTS net_tx_bps     double precision;

COMMENT ON COLUMN skynet.node_metrics.disk_read_bps  IS 'Issue #699: disk read throughput (bytes/sec) measured by the node agent';
COMMENT ON COLUMN skynet.node_metrics.disk_write_bps IS 'Issue #699: disk write throughput (bytes/sec) measured by the node agent';
COMMENT ON COLUMN skynet.node_metrics.disk_iops      IS 'Issue #699: disk read+write operations/sec measured by the node agent';
COMMENT ON COLUMN skynet.node_metrics.net_rx_bps     IS 'Issue #699: inbound network bandwidth (bytes/sec) measured by the node agent';
COMMENT ON COLUMN skynet.node_metrics.net_tx_bps     IS 'Issue #699: outbound network bandwidth (bytes/sec) measured by the node agent';
