# Node Config Drift Detection (#730)

Detect when a node's effective runtime config diverges from its declared
fleet baseline — hand-edited startup flags, wrong `gcmode`, missing RPC
modules, or a different chain config — and alert on it.

## How it works

1. **Baseline** — the operator declares the desired config in a versioned
   YAML file per node (or per role, distributed identically to each node in
   the role).
2. **Effective config** — node wrapper tooling dumps the node's *effective*
   runtime config (startup flags, gcmode, ports, enabled RPC modules, gas
   target, chain config hash) to a small JSON file.
3. **Agent diff** — the agent validates the baseline on load, re-diffs
   whenever the effective config file changes, and attaches a `config_drift`
   section to every heartbeat.
4. **Dashboard** — the heartbeat route persists the latest status plus a
   change history, fires a deduped `config_drift` alert while drifted
   (auto-resolved when the node matches its baseline again), and exposes the
   status over the API.

## Baseline format (version 1)

```yaml
version: 1                    # required; only version 1 is understood today
role: masternode              # optional, informational (surfaced in alerts)
config:
  gcmode: full                # full | archive
  port: 30303                 # P2P listen port
  rpc_port: 8545              # HTTP JSON-RPC port
  ws_port: 8546               # WebSocket port
  rpc_modules: [eth, net, web3, txpool, XDPoS]   # order-insensitive set
  gas_target: 80000000        # block gas target
  chain_config_hash: "0x…"    # hash of the chain config (genesis params)
  flags:                      # extra startup flags (cosmetic class)
    verbosity: "3"
```

Rules:

- Only fields **present** in the baseline are checked — an absent field
  means "don't care".
- The file is validated by the agent on load: unknown keys, an unsupported
  `version`, out-of-range ports, negative gas target, or empty values abort
  agent startup with a clear error. A typo must never silently disable the
  checks.
- `rpc_modules` is compared as an order- and case-insensitive set.

## Effective config JSON

Written by node wrapper tooling (systemd unit, container entrypoint, …) at a
path the agent reads via `--node-config-file`:

```json
{
  "gcmode": "full",
  "port": 30303,
  "rpc_port": 8545,
  "ws_port": 8546,
  "rpc_modules": ["eth", "net", "web3", "txpool", "XDPoS"],
  "gas_target": 80000000,
  "chain_config_hash": "0x…",
  "flags": { "verbosity": "3" }
}
```

## Severity classes

| Drifted field | Severity | Why |
|---|---|---|
| `chain_config_hash` | **critical** | the node runs different chain parameters than the fleet |
| `gcmode`, `port`, `rpc_port`, `ws_port`, `rpc_modules`, `gas_target` | **warning** | behavioral drift (RPC surface, sync behavior, block building) |
| `flags.*` | **info** | cosmetic startup-flag drift |

The alert severity is the worst drifted field; the alert message carries the
human-readable diff (`field: expected "…", got "…" (severity)`), worst first.

## Agent usage

```bash
./xdcnet-agent --node-id my-node-001 \
  --config-baseline /etc/xdc/baseline.yaml \
  --node-config-file /var/lib/xdc/effective-config.json
```

(or `XDCNET_CONFIG_BASELINE` / `XDCNET_NODE_CONFIG_FILE`). A node matching
its baseline reports `"ok": true` with an empty item list and the check
passes silently — no alert, no history row.

## Heartbeat payload

```json
{
  "config_drift": {
    "checked_at": "2026-07-26T12:00:00Z",
    "baseline_version": 1,
    "role": "masternode",
    "ok": false,
    "items": [
      { "field": "chain_config_hash", "expected": "0xabc…", "actual": "0xdef…", "severity": "critical" }
    ]
  }
}
```

The ingestion route (`POST /api/v1/nodes/heartbeat`) accepts both
`config_drift` (Go agent) and `configDrift`.

## API

- `GET /api/v1/nodes/[id]/config-drift` — latest status (with the agent-side
  `checkedAt` last-checked timestamp) plus change history
  (`?limit=`, default 50, max 200).
- `GET /api/v1/fleet/config-drift` — fleet view of all reporting nodes,
  drifted first (`?driftedOnly=true` for just the diverged ones), with a
  `{ reporting, drifted }` summary.

## Storage

Migration `181_config_drift`:

- `skynet.node_config_drift` — one row per node, latest status (upserted on
  every report).
- `skynet.node_config_drift_history` — append-only audit trail, one row per
  drift-signature *change* (drift appears, changes shape, or clears).

Alerts are stored in `skynet.alerts` with `rule_type = 'config_drift'` and a
fingerprint of `config_drift-<node>-<signature hash>`, so repeated reports
of the same drift do not duplicate while a different drift alerts again.
