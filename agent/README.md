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
  "version": "1.0.0",
  "block_height": 12345678,
  "peer_count": 25,
  "is_syncing": false,
  "sync_progress": 100.0,
  "rpc_latency_ms": 12,
  "xdc_client": {
    "found": true,
    "pid": 42,
    "process_name": "XDC",
    "exe_path": "/usr/bin/XDC",
    "version": "1.4.6-stable",
    "datadir": "/var/lib/xdc",
    "p2p_port": 30303,
    "rpc_port": 8545,
    "ws_port": 8546
  }
}
```

## XDC client auto-discovery (#701)

Enabled by default (`--client-discovery=false` or
`XDCNET_CLIENT_DISCOVERY=false` disables it). Each heartbeat scans the
process table for the XDC chain client (`XDC`/`XDCChain` binaries and
common wrapper names), parses its startup flags for `--datadir`, `--port`,
`--rpcport` and `--wsport`, and probes the binary for its version
(`<exe> version`, falling back to `--version`). The version probe is cached
per binary path + modification time, so it runs once per client upgrade,
not once per heartbeat. When no client is running, the section reports
`"found": false`; when the agent itself is the only match
(`xdcnet-agent`), it is excluded.

```json
{
  "xdc_client": { "found": false }
}
```

When snapshot telemetry is enabled (see below), a `snapshot` object is added:

```json
{
  "snapshot": {
    "restore_status": "succeeded",
    "restored_at": "2026-07-26T10:00:00Z",
    "source": "https://download.xinfin.network/xdcchain.tar",
    "duration_seconds": 612.5,
    "size_bytes": 123456789,
    "integrity_status": "ok",
    "integrity_checked_at": "2026-07-26T12:00:00Z"
  }
}
```

## Snapshot integrity + restore telemetry (#733)

When `--snapshot-state-file` points at the JSON state file written by
bootstrap tooling after restoring from a chain snapshot, the agent reports
the last restore outcome (`restore_status`: `succeeded`/`failed`, plus
source, duration and size) and re-verifies the restored archive against the
recorded SHA-256 (`integrity_status`: `ok`/`mismatch`/`unknown`). The
checksum is recomputed only when the state file changes, not every
heartbeat. Without a state file (or without the flag) no `snapshot` field
is sent. Expected state file format:

```json
{
  "restored_at": "2026-07-26T10:00:00Z",
  "success": true,
  "source": "https://download.xinfin.network/xdcchain.tar",
  "duration_seconds": 612.5,
  "size_bytes": 123456789,
  "archive_path": "/var/lib/xdc/xdcchain.tar",
  "checksum_sha256": "<hex sha256 of the archive>"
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
# Auto-register (no node ID required on first start)
./xdcnet-agent

# Or provide an existing node ID and API key
./xdcnet-agent --node-id my-node-001 --api-key xdc_...

# Custom endpoint and interval
./xdcnet-agent --node-id my-node-001 \
  --endpoint https://dashboard.example.com/api/v1/nodes/heartbeat \
  --api-key xdc_... \
  --interval 15s

# Or use environment variables
export XDCNET_NODE_ID=my-node-001
export XDCNET_API_KEY=xdc_...
./xdcnet-agent
```

## Configuration

| Flag | Env Var | Default | Description |
|------|---------|---------|-------------|
| `--node-id` | `XDCNET_NODE_ID` | (auto-register) | Unique node identifier |
| `--api-key` | `XDCNET_API_KEY` | (auto-register) | Dashboard API key; required for `/api/v1/nodes/...` endpoints |
| `--endpoint` | — | `http://localhost:3000/api/v1/nodes/heartbeat` | Dashboard heartbeat API URL |
| `--identify-endpoint` | `XDCNET_IDENTIFY_ENDPOINT` | derived from `--endpoint` | Auto-registration endpoint `/api/v1/nodes/identify` |
| `--state-file` | `XDCNET_STATE_FILE` | `/var/lib/xdcnet-agent/state.json` | Persisted credentials from auto-registration |
| `--xdc-rpc-url` | `XDC_RPC_URL` | `http://127.0.0.1:38545/` | XDC node JSON-RPC URL; set to `off` to disable health checks |
| `--notification-endpoint` | `XDCNET_NOTIFICATION_ENDPOINT` | derived from `--endpoint` | Notification endpoint `/api/v1/notifications` |
| `--network` | `XDCNET_NETWORK` | `mainnet` | Network reported during auto-registration |
| `--client-type` | `XDCNET_CLIENT_TYPE` | `XDC` | Client type reported during auto-registration |
| `--interval` | — | `30s` | Heartbeat interval |
| `--spool-dir` | `XDCNET_SPOOL_DIR` | user cache dir | Store-and-forward spool directory; `off` disables |
| `--otel-endpoint` | `OTEL_EXPORTER_OTLP_ENDPOINT` | disabled | OTLP/HTTP collector base URL; when set, each heartbeat POST is a span and carries a W3C `traceparent` header (#1134) |
| `--spool-max-entries` | — | `10000` | Max buffered heartbeats (oldest dropped beyond this) |
| `--spool-max-age` | — | `24h` | Discard buffered heartbeats older than this |
| `--snapshot-state-file` | `XDCNET_SNAPSHOT_STATE_FILE` | (disabled) | Snapshot restore state file for integrity/restore telemetry (#733) |
| `--config-baseline` | `XDCNET_CONFIG_BASELINE` | (disabled) | Desired-state config baseline YAML for drift detection (#730) |
| `--node-config-file` | `XDCNET_NODE_CONFIG_FILE` | — | Node's effective config JSON dump (required with `--config-baseline`) |
| `--client-discovery` | `XDCNET_CLIENT_DISCOVERY` | `true` | Auto-discover the XDC client process/ports/datadir/version (#701) |
| `--log-file` | `XDCNET_LOG_FILE` | (disabled) | Node log file to tail and ship to the dashboard (#700) |
| `--log-source` | `XDCNET_LOG_SOURCE` | `file` | `file`, `docker` or `journald` (#1171). Opt-in; same batching, spool and redaction for all sources |
| `--log-container` | `XDCNET_LOG_CONTAINER` | (none) | Container name/id for `--log-source docker` |
| `--log-unit` | `XDCNET_LOG_UNIT` | (none) | systemd unit for `--log-source journald` |
| `--docker-socket` | `XDCNET_DOCKER_SOCKET` | `/var/run/docker.sock` | Docker Engine API unix socket |
| `--blockperf-every` | `XDCNET_BLOCKPERF_EVERY` | `100` | Send one block-import timing sample (`block_perf` heartbeat field) per N blocks parsed from shipped logs (geth/XDPoSChain, reth, erigon); `0` disables (#1174) |
| `--log-endpoint` | `XDCNET_LOG_ENDPOINT` | `http://localhost:3000/api/v1/logs/ingest` | Dashboard log ingest endpoint (#700) |
| `--log-batch-size` | — | `100` | Max log lines per shipped batch (#700) |
| `--log-flush-interval` | — | `10s` | How often new log lines are collected and shipped (#700) |
| `--plugin-dir` | `XDCNET_PLUGIN_DIR` | (disabled) | Directory of custom check plugin executables run per heartbeat (#667) |
| `--plugin-timeout` | — | `5s` | Per-plugin execution timeout (#667) |
| `--sampling-tier` | `XDCNET_SAMPLING_TIER` | `standard` | `standard` (per-heartbeat) or `high` (sub-heartbeat aggregates) (#667) |
| `--high-res-interval` | `XDCNET_HIGH_RES_INTERVAL` | `1s` | Sample interval in the high sampling tier (#667) |
| `--metrics-addr` | `SKYNET_AGENT_METRICS_ADDR` | (disabled) | Serve Prometheus `/metrics` + `/healthz`; a bare port (`9100`) binds `127.0.0.1` (#1178) |
| `--check` / `validate` | — | off | Validate config and probe node RPC + dashboard, then exit (#1153) |
| `--signing-secret` | `XDCNET_SIGNING_SECRET` | (disabled) | Opt-in HMAC request signing: sends `X-Skynet-Timestamp` and `X-Skynet-Signature` (HMAC-SHA256 over `METHOD\nPATH\nTS\nsha256hex(body)`); use the node's signing secret from `POST /api/v1/admin/nodes/{id}/signing` (#1152) |
| `--host-health` | `XDCNET_HOST_HEALTH` | `true` | Send the `host_health` heartbeat block (see below) |
| `--datadir` | `XDCNET_DATADIR` | discovered, then `/` | Datadir used to pick the filesystem and disk for fs/IO health |
| — | `XDCNET_MAINTENANCE_FILE` | `/var/lib/xdcnet-agent/maintenance` | If this file exists the heartbeat carries `planned_maintenance`, which suppresses the unexpected-reboot alert. Create it at least 2 minutes before a planned reboot |

## Host health (#1170 #1179 #1180 #1181 #1182 #1184)

Each heartbeat carries an optional `host_health` object (Linux `/proc` and
`/sys`; other platforms send what they can). Every field is optional: a signal
the host cannot provide (no PSI, no `smartctl`, no conntrack, no systemd) is
**omitted**, never zero-filled, and no probe can fail the heartbeat.

| Block | Fields | Source |
|---|---|---|
| top level | `boot_time`, `uptime_sec`, `planned_maintenance` | `/proc/stat` btime, `/proc/uptime` |
| `saturation` | `psi_{cpu,io,memory}_some_pct`, `load1`, `load5`, `swap_used_pct`, `oom_kills_delta`, `io_util_pct`, `io_await_ms` | `/proc/pressure/*`, `/proc/loadavg`, `/proc/meminfo`, `/proc/vmstat`, `/proc/diskstats` deltas for the datadir device |
| `filesystem` | `inodes_used_pct`, `inodes_free`, `fs_readonly`, `fs_mountpoint`, `fs_device` | statfs + `/proc/mounts` for the datadir |
| `network` | `net_rx_err_pct`, `net_tx_err_pct`, `net_drop_pct`, `tcp_retrans_pct`, `conntrack_used_pct`, `fd_used_pct` | `/proc/net/dev` (non-loopback, non-virtual NICs combined), `/proc/net/snmp`, `/proc/sys/net/netfilter`, `/proc/sys/fs` |
| `client_process` | `pid`, `cpu_pct`, `rss_bytes`, `open_fds`, `threads`, `start_time`, `uptime_sec`, `container.*` | `/proc/<pid>`; Docker Engine API on `/var/run/docker.sock` when the client runs in a container |
| `client_unit` | `manager`, `unit`, `active_state`, `sub_state`, `n_restarts`, `result`, `oom_killed` | `systemctl show` (3 s timeout) or Docker inspect |
| `hardware` | `nvme_percentage_used`, `nvme_critical_warning`, `temp_max_c`, `ecc_uncorrectable`, `raid_degraded` | `smartctl -j -a` (only if installed, cached 10 min, 2 s timeout), hwmon/thermal, EDAC, `/proc/mdstat` |

Rates (`io_*`, `net_*`, `tcp_retrans_pct`, `oom_kills_delta`, `cpu_pct`) are
absent on the first sample after start. The agent's headline `disk_pct` still
reports `/`; the datadir filesystem is reported under `filesystem`.

## Config drift detection (#730)

When `--config-baseline` is set, the agent validates the baseline YAML on
load (unknown keys, wrong `version`, out-of-range ports, etc. abort startup),
reads the node's *effective* runtime config from the `--node-config-file`
JSON dump, and attaches a `config_drift` section to every heartbeat:

```json
{
  "config_drift": {
    "checked_at": "2026-07-26T12:00:00Z",
    "baseline_version": 1,
    "role": "masternode",
    "ok": false,
    "items": [
      { "field": "chain_config_hash", "expected": "0xabc…", "actual": "0xdef…", "severity": "critical" },
      { "field": "gcmode", "expected": "full", "actual": "archive", "severity": "warning" },
      { "field": "flags.verbosity", "expected": "3", "actual": "5", "severity": "info" }
    ]
  }
}
```

A node matching its baseline reports `"ok": true` with an empty `items` list.
Severity classes: `chain_config_hash` mismatch is `critical`; gcmode, ports,
RPC modules and gas target drift are `warning`; extra startup flags are
`info`. The effective config file is re-diffed only when it changes on disk.

See [docs/CONFIG-DRIFT.md](../docs/CONFIG-DRIFT.md) for the baseline format
reference.

## Auto-registration (#417)

When `--node-id` is omitted and no `XDCNET_NODE_ID` is set, the agent
auto-registers via `POST /api/v1/nodes/identify`. It builds a stable
fingerprint (`{identifier}@{public_ip}:{client_type}:{network}`) from the
machine ID, public IP, `--client-type`, and `--network`, then persists the
returned `nodeId`, `apiKey`, and `name` to `--state-file`:

- Linux: `/var/lib/xdcnet-agent/state.json`
- Windows: `%PROGRAMDATA%\xdcnet-agent\state.json`

On subsequent starts the agent loads the state file and skips registration.
If the dashboard responds with HTTP 401/403, the agent automatically
re-registers and overwrites the state file.

## XDC node health (#416)

Each heartbeat queries the local XDC JSON-RPC at `--xdc-rpc-url`
(`XDC_RPC_URL`, default `http://127.0.0.1:38545/`) and reports:

- `block_height` from `eth_blockNumber`
- `is_syncing` and `sync_progress` from `eth_syncing`
- `peer_count` from `admin_peers`
- `rpc_latency_ms`

If the RPC is unreachable for 3 consecutive heartbeats, the agent sends a
`rpc_error` notification to `/api/v1/notifications` so operators are alerted.

## Node log shipping (#700)

When `--log-file` points at the node's client log (e.g. `xdc.log`), the agent
tails it and ships newly appended lines in batches to the dashboard's
centralized log store (`POST --log-endpoint`, default
`/api/v1/logs/ingest`), where they become searchable fleet-wide
(`GET /api/v1/fleet/logs`, UI at `/fleet/logs`).

- The tail starts at the **end** of the file — only lines written after
  agent start are shipped, so a large existing log never floods the
  dashboard.
- Severity is parsed from geth/XDC-style level tokens (`INFO`, `WARN`,
  `ERROR`, `DEBUG`, `TRACE`; `WARNING`→`WARN`, `CRIT`/`FATAL`→`ERROR`) and
  defaults to `INFO`. Lines are capped at 2000 chars.
- Undeliverable batches go to a dedicated spool under `<spool-dir>/logs`
  (sharing the heartbeat spool's caps) and replay, oldest first, once the
  endpoint recovers. Log rotation/truncation is detected and the tail
  resumes from the start of the new file.
- The node must already be registered (heartbeated) before its logs are
  accepted — rows reference the node id.

Batch payload:

```json
{
  "node_id": "550e8400-e29b-41d4-a716-446655440000",
  "timestamp": "2026-07-26T12:00:10Z",
  "source": "xdc.log",
  "entries": [
    { "ts": "2026-07-26T12:00:09Z", "level": "INFO", "line": "INFO [07-26|12:00:09.000] Imported new chain segment" }
  ]
}
```

## Custom check plugins (#667)

When `--plugin-dir` points at a directory of executable check scripts, the
agent runs each one per heartbeat (re-scanning the directory every time, so
plugins can be added or removed without an agent restart) and attaches the
results as a `custom_checks` array. Plugin contract:

- Exit code `0` → `"ok"`, `1` → `"warning"`, anything else → `"error"`;
  exceeding `--plugin-timeout` (default 5s) → `"timeout"`.
- Stdout may be a JSON object with an optional `"message"` string and a
  `"metrics"` object of name→number values. Non-JSON output becomes the
  message (first line only); output is capped at 4 KiB.
- Non-executable files and subdirectories are skipped, and at most 32
  plugins run per heartbeat. A missing/unreadable directory simply disables
  the feature — plugin failures never kill the heartbeat.

```json
{
  "custom_checks": [
    { "name": "peer-check", "status": "ok", "duration_ms": 12, "message": "all good", "metrics": { "peers": 25 } },
    { "name": "port-8545", "status": "warning", "duration_ms": 3, "message": "degraded" }
  ]
}
```

## High-resolution sampling tier (#667)

The default `standard` tier samples host metrics once per heartbeat, so
short CPU/IO spikes between heartbeats are invisible. With
`--sampling-tier high` a background sampler collects metrics every
`--high-res-interval` (default 1s) and each heartbeat carries a `high_res`
report with per-metric `avg`/`max` over the window since the previous
heartbeat. Raw samples stay on the host (buffer capped at 3600); only the
aggregates are shipped. The field is omitted entirely in the standard tier.

```json
{
  "high_res": {
    "tier": "high",
    "interval_ms": 1000,
    "window_seconds": 30.0,
    "samples": 30,
    "cpu_pct": { "avg": 12.5, "max": 88.1 },
    "mem_pct": { "avg": 45.6, "max": 46.0 },
    "disk_pct": { "avg": 78.9, "max": 78.9 },
    "disk_read_bps": { "avg": 1048576, "max": 8388608 },
    "disk_write_bps": { "avg": 2097152, "max": 4194304 },
    "disk_iops": { "avg": 42, "max": 512 },
    "net_rx_bps": { "avg": 8388608, "max": 16777216 },
    "net_tx_bps": { "avg": 4194304, "max": 8388608 }
  }
}
```

## Install

### systemd

```bash
cd agent && make release            # or download agent-linux-amd64 + .sha256 from a release
sha256sum -c agent-linux-amd64.sha256
sudo install -m 0755 agent-linux-amd64 /usr/local/bin/skynet-agent
sudo install -d /etc/skynet
printf 'XDCNET_API_KEY=xdc_...\nXDC_RPC_URL=http://127.0.0.1:8545\n' | sudo tee /etc/skynet/agent.env >/dev/null
sudo chmod 600 /etc/skynet/agent.env
sudo cp skynet-agent.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now skynet-agent
```

State and spool live in `/var/lib/skynet-agent` (`StateDirectory`). Paths read by
`--log-file` or `--config-baseline` must be readable by the dynamic service user.

### Docker

```bash
make image                          # builds linux/amd64+arm64, does not push
make image PUSH=--push IMAGE=ghcr.io/<org>/skynet-agent   # publish (needs registry login)
docker run -d --name skynet-agent -v skynet-agent:/data -e XDCNET_API_KEY=xdc_... \
  ghcr.io/xdcindia/skynet-agent:<version>
```

Runs as non-root (uid 65532) on distroless; state is in the `/data` volume.
The Helm chart (`deploy/helm/skynet`, `agent.image.repository`) uses this image.

### Preflight

`skynet-agent validate [flags]` (alias `--check`) checks flag values, the baseline
YAML, spool-dir writability, the node RPC (`eth_blockNumber`) and the dashboard
endpoint + API key (a GET; nothing is written, no auto-registration). It prints one
`FAIL` line per problem and exits 1.

### Prometheus endpoint

`--metrics-addr 9100` serves `/metrics` (spool depth, push failures, last push time,
version, cpu/mem/disk, peers, block height, plugin metrics) and `/healthz` (503 when
the last push is older than 3x `--interval`) on `127.0.0.1:9100`.

## Roadmap

- [x] Real CPU/memory/disk metrics via gopsutil (#699 — includes disk IOPS and network bandwidth)
- [x] Agent-side store-and-forward spool for heartbeats/metrics (#666)
- [x] Snapshot integrity + restore telemetry (#733)
- [x] Node config drift detection vs fleet baseline (#730)
- [x] XDC client auto-discovery: process/ports/datadir/version (#701)
- [x] Node log shipping to the centralized fleet log store (#700)
- [x] Custom check plugins + high-resolution sampling tier (#667)
- [x] Auto-registration via /api/v1/nodes/identify (#417)
- [x] XDC blockchain node health checks (block height, peer count) (#416)
- [x] Prometheus `/metrics` endpoint (#1178)
- [x] Systemd service file (#1183)
- [x] Docker image (#1183)
- [x] `validate` preflight subcommand (#1153)
