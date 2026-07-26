# XDCNet Node Agent v2

Cross-platform heartbeat agent written in Go. Collects real host metrics via
[gopsutil](https://github.com/shirou/gopsutil) — CPU, memory, disk usage, disk
I/O (throughput + IOPS) and network bandwidth — and reports them to the XDCNet
dashboard.

Rate metrics (`disk_read_bps`, `disk_write_bps`, `disk_iops`, `net_rx_bps`,
`net_tx_bps`) are computed from cumulative kernel counters between consecutive
heartbeats, so they are 0 on the first heartbeat after agent start.

## Heartbeat payload

```json
{
  "node_id": "my-node-001",
  "timestamp": "2026-07-26T12:00:00Z",
  "os": "linux",
  "arch": "amd64",
  "cpu_pct": 12.3,
  "mem_pct": 45.6,
  "mem_used_gb": 7.3,
  "mem_total_gb": 16.0,
  "disk_pct": 78.9,
  "disk_used_gb": 394.5,
  "disk_total_gb": 500.0,
  "disk_read_bps": 1048576,
  "disk_write_bps": 2097152,
  "disk_iops": 42,
  "net_rx_bps": 8388608,
  "net_tx_bps": 4194304,
  "version": "1.0.0"
}
```

## Store-and-forward spool (#666)

If the dashboard is unreachable (network error or HTTP 5xx), heartbeats are
buffered to a local JSON-lines spool file on disk and replayed — oldest
first, with their original payloads and timestamps intact — as soon as the
endpoint recovers. The buffer is capped (`--spool-max-entries`, oldest
dropped first) and stale entries expire (`--spool-max-age`).

## Prerequisites

- Go 1.21+

## Build

```bash
# Native build
cd agent
go build -ldflags "-X main.Version=1.0.0" -o xdcnet-agent .

# Cross-compile examples
GOOS=linux   GOARCH=amd64 go build -ldflags "-X main.Version=1.0.0" -o xdcnet-agent-linux-amd64 .
GOOS=darwin  GOARCH=arm64 go build -ldflags "-X main.Version=1.0.0" -o xdcnet-agent-darwin-arm64 .
GOOS=windows GOARCH=amd64 go build -ldflags "-X main.Version=1.0.0" -o xdcnet-agent-windows-amd64.exe .
```

## Usage

```bash
# Required: specify node ID
./xdcnet-agent --node-id my-node-001

# Custom endpoint and interval
./xdcnet-agent --node-id my-node-001 \
  --endpoint https://dashboard.example.com/api/heartbeat \
  --interval 15s

# Or use environment variable
export XDCNET_NODE_ID=my-node-001
./xdcnet-agent
```

## Configuration

| Flag | Env Var | Default | Description |
|------|---------|---------|-------------|
| `--node-id` | `XDCNET_NODE_ID` | (required) | Unique node identifier |
| `--endpoint` | — | `http://localhost:3000/api/heartbeat` | Dashboard API URL |
| `--interval` | — | `30s` | Heartbeat interval |
| `--spool-dir` | `XDCNET_SPOOL_DIR` | user cache dir | Store-and-forward spool directory; `off` disables |
| `--spool-max-entries` | — | `10000` | Max buffered heartbeats (oldest dropped beyond this) |
| `--spool-max-age` | — | `24h` | Discard buffered heartbeats older than this |

## Roadmap

- [x] Real CPU/memory/disk metrics via gopsutil (#699 — includes disk IOPS and network bandwidth)
- [x] Agent-side store-and-forward spool for heartbeats/metrics (#666)
- [ ] XDC blockchain node health checks (block height, peer count)
- [ ] Prometheus `/metrics` endpoint
- [ ] Systemd service file
- [ ] Docker image
