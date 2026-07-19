# SkyNet ↔ SkyOne Integration Guide

> **For the SkyOne teammate working in parallel** — this doc captures exactly how SkyNet currently consumes SkyOne data, the URLs/endpoints it expects, the payloads/responses, and what ends up on the dashboard.
>
> Last reviewed: 2026-07-15

---

## 1. Big Picture

SkyNet is a Next.js 15 dashboard + PostgreSQL (TimescaleDB) backend. SkyOne is the per-node agent that runs beside each XDC client (Geth/PR5, Erigon, Nethermind, Reth).

There are **two directions** of traffic:

1. **SkyOne → SkyNet** (push): The agent collects node metrics and pushes them to SkyNet's ingestion API.
2. **SkyNet → SkyOne** (pull): SkyNet polls the agent for container health / image drift, and sends control actions (restart, resync) to the agent.

```
┌─────────────┐     push heartbeat / bootnodes / restarts     ┌──────────────┐
│  SkyOne     │ ───────────────────────────────────────────────►│   SkyNet     │
│  Agent      │                                               │  Dashboard   │
│  (per node) │ ◄──────────────────────────────────────────────│   + DB       │
└─────────────┘     pull health / image / send actions          └──────────────┘
```

---

## 2. SkyOne → SkyNet (Push)

### 2.1 Base URL

SkyOne pushes to whatever SkyNet URL is configured in the agent. In the bash agent (`agents/skyone/agent.sh`) the default is:

```bash
SKYNET_API="${SKYNET_API_URL:-https://skynet.xdcindia.com/api}"
```

So relative endpoints are appended to that base:

```
POST ${SKYNET_API}/nodes/heartbeat
POST ${SKYNET_API}/nodes/register
GET  ${SKYNET_API}/nodes/${NODE_ID}/status
GET  ${SKYNET_API}/peers/healthy
```

### 2.2 Authentication

All push endpoints require a **Bearer token** in the `Authorization` header:

```http
Authorization: Bearer <API_KEY>
```

The key is obtained from `/nodes/register` (or pre-provisioned) and stored in `/tmp/skynet-node-id` / `/etc/xdc-node/skynet.conf`. SkyNet validates it against `skynet.api_keys` (and checks `node_id` ownership if the key is node-scoped). See `dashboard/lib/auth.ts`.

### 2.3 POST `/nodes/heartbeat` (primary)

**Implementation**: `dashboard/app/api/v1/nodes/heartbeat/route.ts:123`

This is the **main** ingestion endpoint. It accepts a JSON body validated by a Zod schema.

**Key request fields** (all optional unless noted):

| Field | Type | Description |
|-------|------|-------------|
| `nodeId` | UUID (required) | Node ID from registration |
| `blockHeight` | number | Latest block height |
| `peerCount` | number | Number of connected peers |
| `syncing` / `isSyncing` | boolean | Sync state |
| `syncProgress` | number | Sync percentage |
| `clientType` | string | `geth`, `erigon`, `nethermind`, `reth`, `xdc` |
| `clientVersion` | string | Full client version string |
| `nodeType` | string | `masternode`, `standby`, `fullnode` |
| `coinbase` | string | Coinbase address |
| `ipv4` | string | Public IPv4 |
| `chainId` | string/number | 50 for mainnet, 51 for apothem |
| `genesisHash` | string | Genesis hash for verification |
| `healthScore` | number | Composite 0-100 score |
| `rpcLatencyMs` | number | RPC latency |
| `gasPrice` | string | Hex gas price |
| `dockerImage` | string | Configured image tag |
| `system` | object | `{ cpuPercent, memoryPercent, diskPercent, diskUsedGb, diskTotalGb }` |
| `txPool` | object | `{ pending, queued }` |
| `consensus` | object | `{ epoch, round, v2Active, epochProgress, chainId }` |
| `os` | object | `{ type, release, arch, kernel }` |
| `security` | object | `{ score }` — **required for Security Score card** |
| `database` | object | `{ engine, totalSize, chaindata, ancient, state }` — **required for Database/Chain panels** |
| `peerDetails` | object | `{ peers: [...], diversity: { geth, erigon, nethermind, reth, unknown } }` |

**Example body** (trimmed):

```json
{
  "nodeId": "550e8400-e29b-41d4-a716-446655440000",
  "blockHeight": 87654321,
  "peerCount": 25,
  "isSyncing": false,
  "syncProgress": 99.98,
  "clientType": "geth",
  "clientVersion": "XDC/v2.6.8-stable/linux-amd64/go1.22",
  "nodeType": "masternode",
  "coinbase": "0x...",
  "ipv4": "203.0.113.10",
  "chainId": 50,
  "genesisHash": "0x4a9d748bd78a8d0385b67788c2435dcdb914f98a96250b68863a1f8b7642d6b1",
  "healthScore": 95,
  "rpcLatencyMs": 12,
  "gasPrice": "0x12a05f200",
  "dockerImage": "xdcindia/xdc-geth:v2.6.8",
  "system": {
    "cpuPercent": 14.2,
    "memoryPercent": 42.0,
    "diskPercent": 61.5,
    "diskUsedGb": 615,
    "diskTotalGb": 1000
  },
  "txPool": { "pending": 8, "queued": 2 },
  "consensus": { "epoch": 12345, "round": 1, "v2Active": true, "epochProgress": 0.8, "chainId": 50 },
  "os": { "type": "Linux", "release": "Ubuntu 22.04.4 LTS", "arch": "x86_64", "kernel": "5.15.0" },
  "security": { "score": 85 },
  "database": {
    "engine": "LevelDB",
    "totalSize": 660000000000,
    "chaindata": 500000000000,
    "ancient": 120000000000,
    "state": 40000000000
  },
  "peerDetails": {
    "peers": [
      {
        "enode": "enode://abc...",
        "name": "XDC/v2.6.8/linux-amd64",
        "remoteAddress": "10.0.0.5:30303",
        "clientType": "geth",
        "clientVersion": "XDC/v2.6.8",
        "protocols": ["eth/68"],
        "direction": "outbound"
      }
    ],
    "diversity": { "geth": 12, "erigon": 5, "nethermind": 4, "reth": 2, "unknown": 2 }
  }
}
```

**Response**:

```json
{
  "success": true,
  "data": { "ok": true }
}
```

On errors it returns 400/401/403/500 with `{ success: false, error, ... }`. Genesis mismatches may include a top-level `warning`.

### 2.4 POST `/nodes/:id/heartbeat` (legacy, node-specific)

**Implementation**: `dashboard/app/api/v1/nodes/[id]/heartbeat/route.ts`

A looser version that accepts the same data but uses the URL param as the node ID. It is also used by the Go agent (`agent/main.go`). It includes a `Retry-After: 30` header on server errors.

### 2.5 POST `/network/bootnodes`

**Implementation**: `dashboard/app/api/v1/network/bootnodes/route.ts:80`

SkyOne can push a list of known bootnodes to SkyNet's registry.

**Body**:

```json
{
  "nodeId": "550e8400-...",
  "network": "mainnet",
  "bootnodes": [
    { "enode": "enode://abc...@203.0.113.10:30303", "clientType": "geth" }
  ]
}
```

**Response**:

```json
{ "success": true, "upserted": 1 }
```

### 2.6 POST `/nodes/:id/restarts`

**Implementation**: `dashboard/app/api/v1/nodes/[id]/restarts/route.ts`

Records that a restart happened.

**Body**:

```json
{
  "reason": "auto-heal: stalled",
  "restart_type": "auto",
  "blocks_before": 87654320,
  "client_type": "geth"
}
```

---

## 3. SkyNet → SkyOne (Pull / Actions)

SkyNet discovers the SkyOne agent for each node via the per-node DB columns:

```sql
SELECT agent_url, agent_key FROM skynet.nodes WHERE id = <nodeId>;
```

`agent_url` is the full URL prefix (e.g., `http://203.0.113.10:7070`). `agent_key` is the Bearer token SkyNet should use when calling the agent.

### 3.1 Default SkyOne ports

**Implementation**: `dashboard/app/api/v2/nodes/[id]/actions/route.ts:22`

If `skyone_port` is not set in `skynet.nodes`, SkyNet falls back to:

| Client | Port |
|--------|------|
| geth | 7070 |
| erigon | 7071 |
| nethermind | 7072 |
| reth | 8588 |

> **Note**: The SkyOne dashboard page (`dashboard/app/skyone/page.tsx`) links to ports `7070–7073` for Reth, while the action route uses `8588`. This is a known mismatch.

### 3.2 GET `${agent_url}/api/health`

**Implementation**: `dashboard/services/health-checker.ts:35`

Called **every 60 seconds** for every active node that has `agent_url`.

**Headers**:

```http
Authorization: Bearer <agent_key>
Accept: application/json
```

**Timeout**: 5 seconds

**Expected response**:

```json
{
  "status": "healthy",
  "containerName": "xdc-mainnet-gp5",
  "details": { ... }
}
```

`status` must be one of: `healthy`, `unhealthy`, `starting`, `unknown`.

If the request fails or the agent is unreachable, SkyNet marks the container as `unknown` and eventually fires a critical alert after status transitions.

### 3.3 GET `${agent_url}/api/container/image`

**Implementation**: `dashboard/services/health-checker.ts:208`

Called **every 5 minutes** for image-tag drift detection.

**Headers**:

```http
Authorization: Bearer <agent_key>
```

**Expected response**:

```json
{
  "containerName": "xdc-mainnet-gp5",
  "image": "xdcindia/xdc-geth",
  "tag": "v2.6.8",
  "digest": "sha256:...",
  "createdAt": "2026-07-01T00:00:00Z",
  "status": "running",
  "restartCount": 0
}
```

SkyNet compares `data.tag` to `nodes.docker_image`. If they differ, it creates an `image-drift` alert.

### 3.4 POST `http://host:skyonePort` (JSON-RPC actions)

**Implementation**: `dashboard/app/api/v2/nodes/[id]/actions/route.ts:47`

SkyNet sends control actions to the agent as JSON-RPC 2.0 requests over plain HTTP.

**Headers**:

```http
Content-Type: application/json
```

**Body for `restart`**:

```json
{ "jsonrpc": "2.0", "id": 1, "method": "skyone_restart", "params": [] }
```

**Body for `resync`**:

```json
{ "jsonrpc": "2.0", "id": 1, "method": "skyone_resync", "params": [] }
```

The route also directly calls the XDC client RPC on `rpc_port` (default 8545) for:

- `rollback` → `debug_setHead(blockHex)`
- `add-peer` → `admin_addPeer(enode)`

### 3.5 GET `/api/v2/fleet/peers` → SkyNet calls RPC via SkyOne

**Implementation**: `dashboard/app/api/v2/fleet/peers/route.ts`

SkyNet reads `skynet.nodes.rpc_url` and calls `admin_peers` directly on the node's RPC. It does **not** go through the SkyOne HTTP API; it uses the RPC URL stored by the SkyOne registration/heartbeat flow.

---

## 4. What SkyOne Data Shows on the Dashboard

### 4.1 `/skyone` — SkyOne Dashboard Page

**File**: `dashboard/app/skyone/page.tsx:45`

This page is just a launcher. It shows four cards linking directly to the client-specific dashboards hosted by the SkyOne agent:

| Client | Link generated |
|--------|---------------|
| XDC (v2.6.8) | `http://<hostname>:7070` |
| Erigon XDC | `http://<hostname>:7071` |
| Nethermind XDC | `http://<hostname>:7072` |
| Rust XDC | `http://<hostname>:7073` |

It does **not** fetch data from SkyOne itself; it just opens the agent's own UI.

### 4.2 `/nodes/[id]` — Node Detail Page

**File**: `dashboard/app/nodes/[id]/page.tsx`

Data comes from `GET /api/v1/nodes/[id]/status` (which is built from the latest heartbeat stored in `skynet.node_metrics` and `skynet.nodes`).

SkyOne-sourced sections:

| Section | Data field / API | Where it comes from |
|---------|------------------|---------------------|
| Hero Section | `status.*`, `metrics[]` | Latest heartbeat + metric history |
| Security Score | `status.security.score`, `status.security.issues` | `heartbeat.security` |
| Database Deep-Dive | `GET /api/v1/nodes/[id]/database` | `heartbeat.database` + `skynet.db_size_history` |
| Chain Data Breakdown | `GET /api/v1/nodes/[id]/database` | `heartbeat.database` |
| System Information | `status.system`, `status.os`, `status.dockerImage`, `status.ipv4`, `status.coinbase`, `status.chainId` | `heartbeat.system`, `heartbeat.os`, `heartbeat.dockerImage`, `heartbeat.ipv4`, `heartbeat.coinbase`, `heartbeat.chainId` |
| State Scheme | `node.state_scheme` | Sent during registration |
| Startup Parameters | `node.startup_params` | Sent during registration |
| Client Version | `status.clientVersion` | `heartbeat.clientVersion` |
| XDPoS Consensus | `status.consensus.*` | `heartbeat.consensus` |
| Restart History | `GET /api/v1/nodes/[id]/restarts` | Agent reports restarts |

### 4.3 `/` — Fleet Overview

**File**: `dashboard/components/FleetOverview.tsx`

Calls `GET /api/v1/fleet/overview` (and falls back to `/api/v1/fleet/status`).

Displays from SkyOne data:

- Node status, block height, peer count, CPU/memory/disk
- Client type/version (from `heartbeat.clientType` / `heartbeat.clientVersion`)
- Sync percentage and the `stalled` flag (`nodes.stalled`)
- Client diversity distribution
- Network distribution
- Active incidents
- Fleet health score

The `stalled` flag is pulled directly from `skynet.nodes.stalled`.

### 4.4 Other dashboard components that read SkyOne data

| Component | File | Data source | What it shows |
|-----------|------|-------------|---------------|
| `DatabasePanel` | `dashboard/app/nodes/[id]/components/DatabasePanel.tsx` | `GET /api/v1/nodes/[id]/database` | Total DB size, engine badge, growth rate/day, est. days to fill, size breakdown, 7-day sparkline |
| `ChainDataPanel` | `dashboard/app/nodes/[id]/components/ChainDataPanel.tsx` | `GET /api/v1/nodes/[id]/database` | Live chaindata, freezer, state trie, freezer ratio |
| `SecurityPanel` | `dashboard/app/nodes/[id]/components/SecurityPanel.tsx` | `status.security.*` | Score arc (0-100), issue list, security label |
| `StoragePanel` | `dashboard/app/nodes/[id]/components/StoragePanel.tsx` | `status.storage.*` | Storage type, IOPS, disk usage, mount point, chain vs DB bar |
| `NethermindPanel` | `dashboard/app/nodes/[id]/components/NethermindPanel.tsx` | `metrics` prop | `XdcStateRootCache` hits/misses, cache size, pruned blocks, DB size |
| `LogViewerPanel` | `dashboard/app/nodes/[id]/components/LogViewerPanel.tsx` | `GET /api/v2/nodes/[id]/logs?port=<skyonePort>&tail=200` | Streamed container logs |
| `RestartHistory` | `dashboard/app/nodes/[id]/components/RestartHistory.tsx` | `GET /api/v1/nodes/[id]/restarts` | Restart count, auto-heal status |

---

## 5. Data Stored in SkyNet DB (from SkyOne)

These tables/columns are populated by the SkyOne heartbeat:

| Table | Key columns populated by SkyOne |
|-------|---------------------------------|
| `skynet.nodes` | `block_height`, `peer_count`, `is_syncing`, `client_type`, `ipv4`, `coinbase`, `docker_image`, `health_score`, `chain_id`, `last_heartbeat`, `last_seen`, `stalled`, `state_scheme`, `startup_params`, `db_engine`, `db_total_size`, `db_chaindata_size`, `db_ancient_size` |
| `skynet.node_metrics` | `block_height`, `peer_count`, `is_syncing`, `sync_percent`, `cpu_percent`, `memory_percent`, `disk_percent`, `disk_used_gb`, `disk_total_gb`, `tx_pool_pending`, `tx_pool_queued`, `gas_price`, `rpc_latency_ms`, `client_type`, `client_version`, `node_type`, `coinbase`, `ipv4`, `os_type`, `os_release`, `os_arch`, `kernel_version`, `db_engine`, `db_total_size`, `db_chaindata_size`, `db_ancient_size`, `db_state_size`, `consensus_epoch`, `consensus_round`, `consensus_v2`, `epoch_progress`, `chain_id`, `health_score`, `security_score`, `security_issues` |
| `skynet.peer_snapshots` | Peer list from `heartbeat.peerDetails.peers` |
| `skynet.db_size_history` | Snapshot of `database.totalSize/chaindata/ancient` (throttled to 1 per 10 min) |
| `skynet.container_health` | Pulled from SkyOne `/api/health` |
| `skynet.alerts` | Generated when health transitions to unhealthy or image drift is detected |
| `skynet.bootnodes` | Pushed from SkyOne `/network/bootnodes` |
| `skynet.node_actions` | Records actions sent via `/api/v2/nodes/[id]/actions` |

---

## 6. Authentication Summary

| Direction | Auth mechanism | Secret location |
|-----------|---------------|-----------------|
| SkyOne → SkyNet | `Authorization: Bearer <API_KEY>` | `skynet.conf` / state file; SkyNet validates against `skynet.api_keys` |
| SkyNet → SkyOne | `Authorization: Bearer <agent_key>` | `skynet.nodes.agent_key` |
| Dashboard → SkyNet APIs | Session/cookie or `X-API-Key` | `process.env.DASHBOARD_API_KEY` for actions |

---

## 7. Known Gaps / Things to Watch Out For

1. **SkyOne agent in this repo (`agents/skyone/agent.sh`) is push-only.** It does not implement the HTTP endpoints (`/api/health`, `/api/container/image`) that `dashboard/services/health-checker.ts` expects. The actual HTTP SkyOne agent is maintained in the `xdc-node-setup` project.

2. **Missing v2 logs route.** `LogViewerPanel.tsx` calls `/api/v2/nodes/[id]/logs?port=...`, but the codebase only has a v1 mock route at `/api/v1/nodes/[id]/logs`. This will 404 unless SkyOne exposes it or the SkyNet backend route is added.

3. **Reth port mismatch.** `/skyone` page links to `:7073` for Reth, but the action route uses `:8588`. The `skyone_port` DB column can override both.

4. **SkyOne agent `/api/metrics` is documented but not consumed by SkyNet.** SkyNet does not currently poll `GET /api/metrics`; it relies on the push heartbeat. If you want SkyNet to display real-time data, the push heartbeat must remain the canonical path.

5. **No `SKYONE_API_KEY` env var in SkyNet.** Despite the existing `docs/SKYONE-API.md` saying `SKYONE_API_KEYS` is used, the real auth uses per-node `skynet.nodes.agent_key` and `skynet.api_keys`.

6. **Container action auth is missing.** The JSON-RPC restart/resync calls to the SkyOne agent do not send an `Authorization` header in `actions/route.ts`. If you add auth to the agent's JSON-RPC listener, this route will break until it is updated.

---

## 8. File References for Deeper Reading

| Topic | File | Line |
|-------|------|------|
| Main heartbeat ingestion | `dashboard/app/api/v1/nodes/heartbeat/route.ts` | 123 |
| Legacy heartbeat | `dashboard/app/api/v1/nodes/[id]/heartbeat/route.ts` | — |
| Container health polling | `dashboard/services/health-checker.ts` | 35, 208 |
| Container actions | `dashboard/app/api/v2/nodes/[id]/actions/route.ts` | 47, 135, 160 |
| Fleet peer matrix | `dashboard/app/api/v2/fleet/peers/route.ts` | 41 |
| Bootnodes push | `dashboard/app/api/v1/network/bootnodes/route.ts` | 80 |
| Node status API | `dashboard/app/api/v1/nodes/[id]/status/route.ts` | 15 |
| Database API | `dashboard/app/api/v1/nodes/[id]/database/route.ts` | 12 |
| SkyOne dashboard page | `dashboard/app/skyone/page.tsx` | 45 |
| Fleet overview | `dashboard/components/FleetOverview.tsx` | 315 |
| Bash SkyOne agent | `agents/skyone/agent.sh` | — |
| Existing SkyOne API docs | `docs/SKYONE-API.md` | — |
| Existing architecture doc | `docs/SKYONE-ARCHITECTURE.md` | — |

---

## 9. Quick Checklist for SkyOne Development

If you are changing SkyOne, make sure these continue to work for SkyNet:

- [ ] `POST <SKYNET>/nodes/heartbeat` accepts the body above and returns `{ success: true, data: { ok: true } }`.
- [ ] `GET <AGENT>/api/health` returns `{ status: "healthy|unhealthy|starting|unknown", containerName, ... }` and accepts Bearer `agent_key`.
- [ ] `GET <AGENT>/api/container/image` returns `{ tag, image, containerName, ... }` and accepts Bearer `agent_key`.
- [ ] JSON-RPC listener on the client port responds to `skyone_restart` and `skyone_resync`.
- [ ] `security.score` is included in the heartbeat so the Security Score card renders.
- [ ] `database.*` (engine, totalSize, chaindata, ancient, state) is included so Database/Chain panels render.
- [ ] `peerDetails.peers` and `peerDetails.diversity` are included so Fleet Overview peer diversity works.
- [ ] `clientType` and `clientVersion` are accurate so the client badges/icons in Fleet Overview are correct.
- [ ] `stalled` detection updates `nodes.stalled` if you push it to SkyNet (or let SkyNet compute it from block-height history).
