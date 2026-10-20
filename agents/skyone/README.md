# SkyOne Agent

The SkyOne agent (`agent.sh`) runs on each XDC node and reports heartbeat data to the SkyNet dashboard.

> **Relationship to `agent/`:** `agents/skyone/agent.sh` is a **second, separate agent**, not an installer for the Go agent in `agent/`. Both report to the SkyNet dashboard; the bash agent is what the onboarding command and `dashboard/scripts/refresh-fleet-agents.sh` install today (checksum-verified, #974). The Go agent is built from source (`agent/Makefile`, `make release`) and is not downloaded by any installer in this repo yet; when one is added it must verify `agent-linux-amd64.sha256` before `chmod +x`.

## What it does

- Collects node metrics (block height, peer count, sync status, CPU/memory/disk)
- Queries the XDC node's JSON-RPC endpoint
- Sends periodic heartbeat POSTs to the SkyNet API (`/api/v1/nodes/heartbeat`)
- Reports consensus info, tx pool stats, client version, and OS details

## Installation

```bash
# Copy to your XDC node
cp agent.sh /path/to/your/node/

# Make executable
chmod +x agent.sh

# Configure environment
export SKYNET_API="https://your-skynet-dashboard.com"
export SKYNET_API_VERSION="v1"  # optional; API version prefix (default: v1)
export NODE_ID="your-unique-node-id"
export RPC_PORT=8545  # or your node's RPC port

# Run (typically via cron or systemd)
./agent.sh
```

Peer auto-injection (`./agent.sh --add-peers`) fetches healthy peers from
`${SKYNET_API}/${SKYNET_API_VERSION}/peers/healthy` and adds them via `admin_addPeer`.

## Tests

```bash
./agent.test.sh   # mocks curl and verifies the peer-injection endpoint path
```

## Ports by Client

| Client       | RPC Port |
|-------------|----------|
| Geth XDC    | 7070     |
| Erigon XDC  | 7071     |
| Nethermind  | 7072     |
| Reth XDC    | 8588     |

## Request signing (#1152)

Set `XDCNET_SIGNING_SECRET` (needs `openssl`) to sign every API call with
`X-Skynet-Timestamp` and `X-Skynet-Signature`, the same scheme as the Go agent
(HMAC-SHA256 over `METHOD\nPATH\nTS\nsha256hex(body)`). Unset = bearer only.
The path signed is the URL path of `SKYNET_API_URL` + endpoint, so it must be
the path the server sees. Note that `openssl -hmac` puts the secret on the
process command line for a few milliseconds.

## Host health (#1170 #1179 #1180 #1181 #1182 #1184)

Each heartbeat adds a `hostHealth` object (same fields as the Go agent's
`host_health`, see `agent/README.md`): PSI, load, swap, OOM delta, datadir
disk busy %, inodes and read-only state, network error/drop/retransmit rates,
conntrack and fd headroom, client process and `systemctl show` unit state,
boot time, temperature, EDAC, md RAID and NVMe wear (`smartctl`, cached 10
min). Unmeasurable signals are omitted. Rate state lives in
`$XDC_STATE_DIR/hosthealth.prev`. Disable with `SKYNET_HOST_HEALTH=false`.
Create `/var/lib/xdcnet-agent/maintenance` (or `XDCNET_MAINTENANCE_FILE`) at
least 2 minutes before a planned reboot to suppress the reboot alert.

## Source

Originally from [XDC-Node-Setup](https://github.com/XDCIndia/XDC-Node-Setup/blob/main/docker/skynet-agent.sh).
Canonical copy now lives in this repo under `agents/skyone/agent.sh`.

## Related Issues

- [#25](https://github.com/XDCIndia/SkyNet/issues/25) — SkyOne agent source missing from repo
- [#27](https://github.com/XDCIndia/SkyNet/issues/27) — Agent code availability
