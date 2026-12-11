# XDC SkyNet

> **UX review:** [Workspace revamp, route inventory and validation](docs/ux/REVAMP.md). The runnable sample preview is available at `/ux-review/index.html` when the dashboard is served. Use `/pages` to find any product page.

<div align="center">

![XDC SkyNet](https://img.shields.io/badge/XDC-SkyNet-blue?style=for-the-badge&logo=server)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg?style=for-the-badge)](LICENSE)
[![Status](https://img.shields.io/badge/Status-Live-brightgreen?style=for-the-badge)](https://xdc.openscan.ai)

**Mission Control for XDC Network**

*The definitive dashboard and API platform for XDC Network owners and operators*

[🌐 Live Dashboard](https://xdc.openscan.ai) • [API Docs](#api-documentation) • [Quick Start](#quick-start) • [Architecture](#architecture)

</div>

---

## 🎯 What is XDC SkyNet?

**XDC SkyNet** is a **dashboard + API platform** for XDC Network owners. It provides real-time monitoring, fleet management, and operational intelligence for your XDC nodes — think **Datadog meets Blockchain Infrastructure**, purpose-built for XDC.

### Key Capabilities

| Capability | Description |
|------------|-------------|
| 📊 **Fleet Management** | Monitor 1 to 1,000 nodes from one screen |
| 🔍 **Node Diagnostics** | Root cause analysis in under 60 seconds |
| 🌍 **Network Intelligence** | Geographic distribution, latency, health scoring |
| 🚨 **Incident Detection** | Auto-detected anomalies with instant alerts |
| 📡 **REST API** | Full-featured API for automation |
| ⚡ **Real-time Updates** | WebSocket support for live dashboards |

> ⚠️ **Note:** XDC SkyNet is **NOT** a node setup toolkit. For deploying XDC nodes, use [XDC Node Setup](https://github.com/AnilChinchawale/XDC-Node-Setup) instead.

---

## Getting Started — choose your path

```
git clone https://github.com/XDCIndia/SkyNet.git
cd SkyNet
```

Then pick the branch that matches your goal:

```
                   ┌──────────────────────────────────────────┐
                   │          What do you want to do?          │
                   └──────────────┬───────────────────────────┘
                                  │
            ┌─────────────────────┼─────────────────────────┐
            │                     │                         │
            ▼                     ▼                         ▼
  ┌──────────────────┐  ┌────────────────────┐  ┌───────────────────────┐
  │ Run a node and   │  │ Develop the        │  │ Operate a self-hosted │
  │ report to a      │  │ dashboard locally  │  │ dashboard instance    │
  │ hosted dashboard │  │                    │  │                       │
  └────────┬─────────┘  └────────┬───────────┘  └───────────┬───────────┘
           │                     │                           │
           ▼                     ▼                           ▼
  Install the SkyOne      ./scripts/dev-bootstrap.sh    See DEPLOYMENT.md
  agent on your node.     (one command, ~5 minutes)     for Docker /
  See xdc-node-setup      Opens http://localhost:3005    Kubernetes setup
  repo for instructions.  with seeded demo fleet.        and env config.
```

### Path A — Install the SkyOne agent on a node

Follow the agent installation guide in the
[XDC Node Setup](https://github.com/XDCIndia/xdc-node-setup) repository.
The agent registers itself and sends heartbeats automatically — no dashboard
code required.

### Path B — Develop the dashboard locally (recommended)

**One command gets you from `git clone` to a working dashboard with demo
data in under 10 minutes:**

```bash
./scripts/dev-bootstrap.sh
```

What it does:

1. Starts `skynet-postgres` (and optional Redis) via `docker-compose.dev.yml`
2. Waits for Postgres to be healthy
3. Runs `npm install` if needed
4. Applies all migrations via `npm run db:migrate`
5. Seeds 3 demo nodes + 2 alert rules (idempotent — safe to run twice)
6. Prints the URL and next steps

After it completes:

```bash
# Copy env (first time only)
# docker-compose.dev.yml exposes Postgres on host port 5433 to avoid conflicts
# with a locally installed Postgres. Update DATABASE_URL accordingly:
#   DATABASE_URL=postgresql://skynet:devonly_change_me@localhost:5433/skynet
cp dashboard/.env.example dashboard/.env.local

# Terminal 1 — Next.js dashboard on :3005
cd dashboard && npm run dev

# Terminal 2 — WebSocket server on :3006 (optional; enables live updates)
cd dashboard && npm run ws
```

Open http://localhost:3005/fleet — the seeded fleet is visible immediately.

If anything goes wrong during setup, see the
[troubleshooting guide](CONTRIBUTING.md#troubleshooting-development-setup)
in CONTRIBUTING.md — it covers env vars, migrations, Postgres auth, the
WebSocket server, and a post-setup verification checklist.

### Path C — Self-hosted production deployment

See [DEPLOYMENT.md](DEPLOYMENT.md) for Docker Compose, Kubernetes manifests,
environment variable reference, SSL/TLS, and backup configuration.

---

## Two-process architecture

SkyNet runs as **two independent processes** that share a single Postgres database
and the same `.env` / `.env.local` file:

```
  Port 3005                            Port 3006
  ┌──────────────────────────┐         ┌──────────────────────────┐
  │   Next.js dashboard      │         │   WebSocket server       │
  │   (dashboard/app/)       │◄───────►│   (dashboard/ws-server.ts│
  │                          │         │                          │
  │   • REST API routes      │         │   • Pushes live metric   │
  │   • Server-side pages    │         │     updates to browsers  │
  │   • Fleet / alerts UI    │         │   • Reads from Postgres  │
  └────────────┬─────────────┘         └──────────────────────────┘
               │
               ▼
  ┌──────────────────────────┐
  │   PostgreSQL (skynet     │
  │   schema) — shared by   │
  │   both processes         │
  └──────────────────────────┘
```

In **development**, run each in its own terminal:

```bash
cd dashboard && npm run dev   # Next.js on :3005
cd dashboard && npm run ws    # WebSocket on :3006
```

In **production**, both are managed by pm2 (see `dashboard/ecosystem.config.js`).
Running only `npm run dev` works but live-update indicators in the UI will be
inactive — that is expected.

---

## 🚀 Quick Start (legacy one-liner)

If you just want to spin up the full stack with Docker:

```bash
git clone https://github.com/XDCIndia/SkyNet.git
cd SkyNet
docker compose up -d      # production stack (postgres + redis + dashboard)
# → http://localhost:3005
```

For local development with hot-reload, use Path B above.

### Connect Your Node

If you're using [XDC Node Setup](https://github.com/XDCIndia/xdc-node-setup), SkyNet integration is automatic.

For manual registration:

```bash
curl -X POST http://localhost:3000/api/v1/nodes/register \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "my-xdc-node",
    "host": "https://rpc.my-node.example.com",
    "role": "masternode",
    "rpcUrl": "https://rpc.my-node.example.com"
  }'
```

---

## ✨ Features

### Dashboard Views

| Feature | Status | Description |
|---------|--------|-------------|
| Executive Dashboard | ✅ Live | Network health, fleet overview, growth metrics |
| Fleet Management | ✅ Live | Multi-node monitoring with health scoring |
| Node Diagnostics | ✅ Live | RPC health, sync status, peer analysis |
| Peer Intelligence | ✅ Live | Geographic map, latency, client versions |
| Incident Detection | ✅ Live | Auto-detected issues with severity |
| Automated Issue Pipeline | ✅ Live | Deduplication, GitHub integration, auto-fixes |
| Validator Leaderboard | 🔄 Beta | Real-time ranking by stake and performance |
| Mobile App | 📅 Q3 2026 | iOS/Android companion app |
| AI Diagnostics | 📅 Q4 2026 | Intelligent root cause analysis |

### API Features

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/v1/nodes/register` | POST | Node self-registration |
| `/api/v1/nodes/heartbeat` | POST | Heartbeat + metrics push |
| `/api/v1/nodes/metrics` | POST | Batch metrics (Prometheus-compatible) |
| `/api/v1/notifications` | POST | Alert/notification receiver |
| `/api/v1/fleet/status` | GET | Fleet overview |
| `/api/v1/nodes/{id}/status` | GET | Individual node status |
| `/api/v1/nodes/{id}/commands` | GET/POST | Remote command queue |

---

## 📡 API Documentation

### Authentication

All API endpoints require Bearer token authentication:

```http
Authorization: Bearer YOUR_API_KEY
```

Configure API keys via the `API_KEYS` environment variable (comma-separated).

### Heartbeat API

Nodes send regular heartbeats to report their status:

```bash
curl -X POST http://localhost:3000/api/v1/nodes/heartbeat \
  -H "Authorization: Bearer YOUR_NODE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "nodeId": "550e8400-e29b-41d4-a716-446655440000",
    "blockHeight": 89234567,
    "syncing": false,
    "syncProgress": 99.8,
    "peerCount": 25,
    "system": {
      "cpuPercent": 45.2,
      "memoryPercent": 62.1,
      "diskPercent": 78.0,
      "diskUsedGb": 450.5,
      "diskTotalGb": 1000.0
    },
    "clientType": "geth",
    "nodeType": "full",
    "syncMode": "full",
    "clientVersion": "v2.6.8-stable",
    "chainDataSize": 485000000000,
    "databaseSize": 520000000000,
    "ipv4": "203.0.113.1",
    "os": {
      "type": "linux",
      "release": "Ubuntu 22.04",
      "arch": "amd64",
      "kernel": "5.15.0"
    }
  }'
```

**Request Fields:**

| Field | Type | Description |
|-------|------|-------------|
| `nodeId` | string (UUID) | Unique identifier for the node |
| `blockHeight` | number | Current blockchain height |
| `syncing` | boolean | Whether node is syncing |
| `syncProgress` | number | Sync percentage (0-100) |
| `peerCount` | number | Number of connected peers |
| `system` | object | System metrics (cpu, memory, disk) |
| `clientType` | string | Client type: `geth`, `erigon`, `geth-pr5` |
| `nodeType` | string | Node type: `full`, `archive`, `fast`, `snap` |
| `syncMode` | string | Sync mode: `full`, `fast`, `snap` |
| `clientVersion` | string | Client version string |
| `chainDataSize` | number | Chain data size in bytes |
| `databaseSize` | number | Database size in bytes |
| `ipv4` | string | Node IPv4 address |
| `os` | object | OS information (type, release, arch, kernel) |

**Response:**

```json
{
  "success": true,
  "data": {
    "ok": true,
    "commands": []
  },
  "incidentsDetected": 0
}
```

### Automated Issue Pipeline

SkyNet includes an automated issue pipeline that receives problems from SkyOne nodes, deduplicates them, and creates GitHub issues with analysis and suggested fixes.

#### How SkyOne Reports Issues

Nodes report issues via the report API:

```bash
curl -X POST http://localhost:3000/api/v1/issues/report \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "nodeId": "550e8400-e29b-41d4-a716-446655440000",
    "nodeName": "xdc-node-01",
    "type": "sync_stall",
    "severity": "high",
    "title": "Block sync stalled at height 89234567",
    "description": "Node has not progressed for over 10 minutes",
    "diagnostics": {
      "blockHeight": 89234567,
      "peerCount": 5,
      "cpuPercent": 45,
      "memoryPercent": 62,
      "diskPercent": 78,
      "clientVersion": "v2.6.8-stable",
      "clientType": "geth",
      "isSyncing": false,
      "recentErrors": ["p2p dial timeout", "sync failed"]
    }
  }'
```

**Issue Types:**

| Type | Severity | Description |
|------|----------|-------------|
| `sync_stall` | warning/high | Block sync has stopped progressing |
| `peer_drop` | critical/high | Peer count dropped critically |
| `disk_critical` | critical/high | Disk usage exceeded threshold |
| `rpc_error` | high/medium | RPC endpoint not responding |
| `bad_block` | critical | BAD BLOCK detected |
| `container_crash` | critical | Node container crashed |

#### Issue Deduplication Logic

The pipeline automatically deduplicates issues:
- Same `node_id` + same `type` + `status = 'open'` + `last_seen` within last 24h = duplicate
- Duplicates increment `occurrence_count` instead of creating new records
- API returns `{ isDuplicate: true, issue: { ... } }` for duplicates

#### GitHub Integration

For critical and high severity issues, SkyNet automatically creates GitHub issues:

1. **Analysis**: Generates solution description based on known patterns
2. **Code Generation**: Provides solution scripts for common problems
3. **GitHub Issue**: Created via `gh` CLI on the appropriate repository
4. **Issue Body** includes:
   - Node details (name, IP, client version)
   - Full diagnostics (metrics, logs, errors)
   - Suggested solution and files to check
   - Ready-to-run fix script

Labels applied: `auto-detected`, severity level, issue type

#### Issue API Endpoints

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/v1/issues/report` | POST | Report new issue from node |
| `/api/v1/issues` | GET | List issues with filters |
| `/api/v1/issues/{id}/resolve` | POST | Mark issue as resolved |

**List Issues Query Parameters:**

```bash
# Get all open critical issues
curl "http://localhost:3000/api/v1/issues?status=open&severity=critical" \
  -H "Authorization: Bearer YOUR_API_KEY"

# Get issues for specific node
curl "http://localhost:3000/api/v1/issues?nodeId=550e8400-...&limit=50" \
  -H "Authorization: Bearer YOUR_API_KEY"
```

**Response:**

```json
{
  "success": true,
  "data": [
    {
      "id": "...",
      "node_id": "...",
      "node_name": "xdc-node-01",
      "type": "sync_stall",
      "severity": "high",
      "title": "Block sync stalled at height 89234567",
      "status": "open",
      "github_issue_url": "https://github.com/AnilChinchawale/xdc-node-setup/issues/123",
      "solution_description": "Sync stall detected. Common causes: insufficient peers...",
      "solution_code": "#!/bin/bash\n# Fix sync stall\n...",
      "occurrence_count": 3,
      "first_seen": "2026-02-14T10:00:00Z",
      "last_seen": "2026-02-14T12:30:00Z"
    }
  ],
  "summary": {
    "open": 5,
    "critical": 1,
    "high": 2,
    "resolved": 12,
    "total": 17
  }
}
```

#### Dashboard Integration

The Issues page (`/issues`) provides:
- **Issue Cards**: Severity badges, occurrence count, duration
- **Filters**: By status (open/resolved) and severity
- **Diagnostics View**: Expandable metrics and logs
- **Solution View**: Suggested fixes with code
- **Resolve Action**: Mark issues as resolved
- **GitHub Links**: Direct links to created issues

Sidebar shows real-time count of open issues.

Get an overview of all registered nodes with real-time metrics:

```bash
curl -X GET http://localhost:3000/api/v1/fleet/status \
  -H "Authorization: Bearer YOUR_API_KEY"
```

**Response:**

```json
{
  "success": true,
  "data": {
    "healthScore": 92,
    "totalNodes": 12,
    "nodes": [
      {
        "id": "550e8400-e29b-41d4-a716-446655440000",
        "name": "xdc-node-01",
        "host": "192.168.1.100",
        "role": "masternode",
        "status": "healthy",
        "blockHeight": 89234567,
        "syncPercent": 100,
        "peerCount": 25,
        "cpuPercent": 45.2,
        "memoryPercent": 62.1,
        "diskPercent": 78.0,
        "lastSeen": "2026-02-14T12:00:00Z",
        "clientType": "geth",
        "nodeType": "full",
        "syncMode": "full",
        "chainDataSize": 485000000000,
        "databaseSize": 520000000000,
        "clientVersion": "v2.6.8-stable"
      }
    ],
    "nodeCounts": {
      "healthy": 10,
      "syncing": 1,
      "degraded": 1,
      "offline": 0
    },
    "incidents": {
      "critical": 0,
      "warning": 2,
      "info": 5,
      "total": 7
    },
    "avgBlockHeight": 89234560,
    "maxBlockHeight": 89234567,
    "lastUpdated": "2026-02-14T12:00:00Z"
  }
}
```

**Response Fields:**

| Field | Type | Description |
|-------|------|-------------|
| `healthScore` | number | Fleet health score (0-100) |
| `totalNodes` | number | Total number of active nodes |
| `nodes` | array | List of nodes with detailed metrics |
| `nodes[].status` | string | Node status: `healthy`, `syncing`, `degraded`, `offline` |
| `nodes[].clientType` | string | Client type: `geth`, `erigon`, `geth-pr5` |
| `nodes[].nodeType` | string | Node type: `full`, `archive`, `fast`, `snap` |
| `nodes[].syncMode` | string | Sync mode: `full`, `fast`, `snap` |
| `nodes[].chainDataSize` | number | Chain data size in bytes |
| `nodes[].databaseSize` | number | Database size in bytes |
| `nodes[].clientVersion` | string | Client version string |
| `nodeCounts` | object | Count of nodes by status |
| `incidents` | object | Active incident counts by severity |

### Node Status API

Get detailed status for a specific node:

```bash
curl -X GET http://localhost:3000/api/v1/nodes/{nodeId}/status \
  -H "Authorization: Bearer YOUR_API_KEY"
```

**Response:**

```json
{
  "node": {
    "id": "550e8400-e29b-41d4-a716-446655440000",
    "name": "xdc-node-01",
    "status": "online",
    "lastHeartbeat": "2026-02-14T12:00:00Z",
    "blockHeight": 89234567,
    "syncing": false,
    "peerCount": 25,
    "healthScore": 95
  },
  "system": {
    "cpuPercent": 45.2,
    "memoryPercent": 62.1,
    "diskPercent": 78.0
  },
  "alerts": []
}
```

### Rate Limiting

| Tier | Limit | Window |
|------|-------|--------|
| Public | 60 req | 1 min |
| Authenticated | 120 req | 1 min |
| Heartbeat | 120 req | 1 min |
| Write | 30 req | 1 min |
| Admin | 300 req | 1 min |

---

## 🚀 Fleet Monitoring Features

### Node Type & Client Display

Each node displays its client type and sync mode:

- **Client Badges**: 🔷 Geth / 🔶 Erigon / 🟢 Geth PR5 / ⚡ XDC
- **Node Types**: Full Node / Archive / Fast Sync / Snap Sync / Minimal Sync / Masternode / Standby
- **Sync Mode**: full, fast, snap, minimal, archive

### Real-Time Storage Metrics

Track blockchain storage usage in real-time:

- **Chain Data Size**: Size of blockchain data on disk
- **Database Size**: Total database storage usage
- Storage displayed in human-readable format (GB, TB)
- Historical storage growth charts

### Block Increase Tracking

Monitor sync progress and block production:

- **Block Increase**: Shows "+N blocks" since last refresh
- **Blocks/min**: Real-time calculation of block processing rate
- **Sync ETA**: Estimated time remaining when syncing
- Block height sparkline charts

### Dynamic Charts (Pure SVG)

All charts are rendered as pure SVG without external libraries:

- **Time Range Selector**: 1h, 6h, 24h views
- **Multi-Series Support**: Block height, peers, CPU, memory, disk, storage
- **Interactive Legend**: Toggle series on/off
- **Responsive Design**: Charts adapt to container size

### Architecture: Agent → API → DB → Dashboard

```
┌────────────────────────────────────────────────────────────────────────┐
│                        XDC SkyNet Data Flow                            │
├────────────────────────────────────────────────────────────────────────┤
│                                                                        │
│  ┌──────────────┐     ┌────────────────┐     ┌─────────────────────┐  │
│  │  XDC Node 1  │────▶│                │────▶│                     │  │
│  └──────────────┘     │                │     │                     │  │
│                       │   Heartbeat    │     │   PostgreSQL        │  │
│  ┌──────────────┐     │   API          │     │   (skynet schema)   │  │
│  │  XDC Node 2  │────▶│   /api/v1/     │────▶│                     │  │
│  └──────────────┘     │   nodes/       │     │   • nodes           │  │
│                       │   heartbeat    │     │   • node_metrics    │  │
│  ┌──────────────┐     │                │     │   • incidents       │  │
│  │  XDC Node N  │────▶│                │────▶│   • peer_snapshots  │  │
│  └──────────────┘     └────────────────┘     └─────────────────────┘  │
│         │                                              │              │
│         │  Every 30-60s                                │              │
│         │  sends:                                      │              │
│         │  • blockHeight                               ▼              │
│         │  • peerCount                   ┌─────────────────────────┐  │
│         │  • system metrics              │                         │  │
│         │  • clientType/nodeType         │   Fleet Dashboard       │  │
│         │  • chainDataSize               │   /fleet                │  │
│         │  • databaseSize                │                         │  │
│         │                                │   • Node cards          │  │
│         │                                │   • Client badges       │  │
│         ▼                                │   • Block tracking      │  │
│  ┌──────────────┐                        │   • Storage metrics     │  │
│  │  Response:   │                        │   • Historical charts   │  │
│  │  • ok: true  │                        │                         │  │
│  │  • commands  │◀───────────────────────│   Real-time updates     │  │
│  │    (remote)  │                        │   every 30s             │  │
│  └──────────────┘                        └─────────────────────────┘  │
│                                                                        │
└────────────────────────────────────────────────────────────────────────┘
```

---

## 🖼️ Dashboard Overview

### Executive Dashboard

The main dashboard provides a high-level overview of your entire fleet:

- **Network Health Score**: Overall fleet health (0-100)
- **Active Nodes**: Online vs total registered nodes
- **Chain Statistics**: Latest block, average block time, TPS
- **Geographic Distribution**: World map of node locations
- **Recent Alerts**: Timeline of incidents and notifications

### Fleet Management

Monitor all your nodes in one view:

- **Health Indicators**: Color-coded status (green/yellow/red)
- **Key Metrics**: Block height, peers, sync status
- **Quick Actions**: Restart, investigate, acknowledge alerts
- **Filtering**: By network, region, client type, status

### Node Diagnostics

Deep-dive into individual node performance:

- **RPC Health Checks**: Response time, error rates
- **Sync Progress**: Blocks behind, estimated completion
- **Peer Analysis**: Connected peers, geographic distribution
- **Resource Usage**: CPU, memory, disk trends
- **Log Viewer**: Recent log entries with search

---

## 🏗️ Architecture

```
┌──────────────────────────────────────────────────────────────────────────┐
│                          XDC SkyNet Architecture                          │
├──────────────────────────────────────────────────────────────────────────┤
│                                                                           │
│  ┌─────────────────┐  ┌─────────────────┐  ┌─────────────────┐           │
│  │   Web Dashboard │  │   Mobile App    │  │   Public API    │           │
│  │   (Next.js 14)  │  │   (React Native)│  │   (REST + WS)   │           │
│  └────────┬────────┘  └────────┬────────┘  └────────┬────────┘           │
│           │                    │                    │                    │
│           └────────────────────┼────────────────────┘                    │
│                                ▼                                         │
│  ┌─────────────────────────────────────────────────────────────┐        │
│  │                    API Gateway (Node.js)                     │        │
│  │  ┌─────────────┐  ┌─────────────┐  ┌─────────────────────┐  │        │
│  │  │    Auth     │  │   Rate      │  │   Request Router    │  │        │
│  │  │   (JWT)     │  │   Limiting  │  │                     │  │        │
│  │  └─────────────┘  └─────────────┘  └─────────────────────┘  │        │
│  └─────────────────────────────────────────────────────────────┘        │
│                                │                                         │
│           ┌────────────────────┼────────────────────┐                    │
│           ▼                    ▼                    ▼                    │
│  ┌───────────────┐    ┌───────────────┐    ┌───────────────┐            │
│  │  Node Service │    │ Alert Service │    │  Analytics    │            │
│  │               │    │               │    │   Service     │            │
│  └───────┬───────┘    └───────┬───────┘    └───────┬───────┘            │
│          │                    │                    │                    │
│          └────────────────────┼────────────────────┘                    │
│                               ▼                                         │
│  ┌─────────────────────────────────────────────────────────────┐        │
│  │                      Data Layer                              │        │
│  │  ┌─────────────┐  ┌─────────────┐  ┌─────────────────────┐  │        │
│  │  │  PostgreSQL │  │    Redis    │  │   Time-Series DB    │  │        │
│  │  │  (Metadata) │  │   (Cache)   │  │   (Metrics)         │  │        │
│  │  └─────────────┘  └─────────────┘  └─────────────────────┘  │        │
│  └─────────────────────────────────────────────────────────────┘        │
│                                                                           │
│  ┌─────────────────────────────────────────────────────────────┐        │
│  │                    External Integrations                     │        │
│  │  ┌─────────────┐  ┌─────────────┐  ┌─────────────────────┐  │        │
│  │  │  XDC Nodes  │  │ XDC Network │  │   Notification      │  │        │
│  │  │  (Heartbeat)│  │  (RPC/API)  │  │   (Email/SMS/Slack) │  │        │
│  │  └─────────────┘  └─────────────┘  └─────────────────────┘  │        │
│  └─────────────────────────────────────────────────────────────┘        │
│                                                                           │
└──────────────────────────────────────────────────────────────────────────┘
```

### Data Flow

1. **Nodes** send heartbeats via the API
2. **API Gateway** validates requests and applies rate limiting
3. **Services** process data and trigger alerts if needed
4. **Data Layer** stores metrics, metadata, and time-series data
5. **Dashboard** queries data for visualization
6. **Notifications** sent via configured channels

### Technology Stack

| Layer | Technology |
|-------|------------|
| Frontend | Next.js 14, TypeScript, Tailwind CSS |
| Backend | Node.js, Express, WebSocket |
| Database | PostgreSQL 14+, Redis |
| Monitoring | Prometheus, Grafana (optional) |
| Deployment | Docker, Docker Compose |

### Design System

- **Font:** Fira Sans (geometric, technical feel)
- **Colors:**
  - Background: `#0A0E1A` (deep obsidian)
  - Cards: `#111827`
  - Accent: `#1E90FF` (electric blue)
  - Text: `#F0F0F0` (off-white)

---

## 🚢 Deployment Guide

### Docker Deployment (Recommended)

```bash
# Clone and configure
git clone https://github.com/XDCIndia/SkyNet.git
cd SkyNet
cp dashboard/.env.example dashboard/.env.local
# Edit .env.local with your settings

# Start services (full production stack)
docker compose up -d

# Access at http://localhost:3005
```

### Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `DATABASE_URL` | Yes | PostgreSQL connection string |
| `API_KEYS` | Yes | Comma-separated list of master API keys |
| `NEXT_PUBLIC_API_URL` | No | Public API base URL |
| `WEBSOCKET_URL` | No | WebSocket server URL |
| `REDIS_URL` | No | Redis URL for distributed rate limiting |
| `LOG_LEVEL` | No | Logging level (debug/info/warn/error) |
| `CORS_ALLOWED_ORIGINS` | No | Comma-separated CORS allowlist. Default: same-origin only (no `Access-Control-Allow-Origin` for absent/mismatched `Origin`); credentials are never allowed |

### Production Deployment

For production deployments, see [DEPLOYMENT.md](DEPLOYMENT.md) for:
- Kubernetes manifests
- Database migration strategies
- SSL/TLS configuration
- Backup and disaster recovery
- Monitoring and alerting setup

---

## Operations

### Deploying to production

`./scripts/deploy.sh` is the **canonical deploy path**. Do not use the manual
`git pull && npm install && pm2 restart` approach — it has no rollback and no
smoke-test, and it has caused two prod incidents this sprint (#303, #304).

```bash
# On the production server, as root (or a sudoer with pm2 access):
cd /root/workspace/SkyNet
sudo ./scripts/deploy.sh
```

What the script does:

1. Captures the current commit SHA + `.env` backup + `pm2 jlist` snapshot for rollback
2. `git reset --hard origin/main` (idempotent — no-op if already current)
3. `npm ci` (reproducible) + `npm run db:migrate` + clean `npm run build`
4. Injects `NEXT_PUBLIC_BUILD_SHA` so `/api/v1/health` reports the real git SHA
5. `pm2 restart skynet-dashboard --update-env`
6. Polls `/api/v1/health` for up to 60s; runs the full endpoint smoke matrix
7. On any failure: auto-rolls back to the previous commit, rebuilds, restarts, and re-smokes
8. Writes a telemetry log to `/var/log/skynet-deploys/<timestamp>.log`

**Override defaults** via environment variables before running:

| Variable | Default | Description |
|----------|---------|-------------|
| `WORKSPACE_DIR` | `/root/workspace/SkyNet` | Repo root on the server |
| `PM2_APP_NAME` | `skynet-dashboard` | pm2 process name |
| `APP_URL` | `http://127.0.0.1:3005` | Base URL for smoke test |
| `LOG_DIR` | `/var/log/skynet-deploys` | Telemetry log directory |
| `HEALTH_TIMEOUT` | `60` | Seconds to wait for health ok |
| `DRY_RUN` | unset | Set to `1` to skip git/pm2 steps |

### Running smoke tests independently

```bash
# Against local dashboard:
BASE_URL=http://127.0.0.1:3005 ./scripts/smoke-test.sh

# Against a staging environment:
BASE_URL=https://staging.your-domain.com ./scripts/smoke-test.sh
```

The smoke matrix covers:

| Endpoint | Expected |
|----------|----------|
| `GET /api/v1/health` | `status:"ok"` |
| `GET /api/v1/fleet/status` | 200 |
| `GET /api/v1/network/stats` | 200 or 503 (Sprint 4 #255 degraded shape) |
| `GET /api/v1/incidents` | 200 |
| `GET /api/v1/nodes/undefined/database` | 400 (Sprint 3 #235 guard) |
| `POST /api/v1/nodes/heartbeat` (no auth) | 401 (Sprint 5 #270) |

---

## 🤝 Contributing

We welcome contributions! Here's how to get started:

1. **Fork** the repository
2. **Create** a feature branch: `git checkout -b feature/my-feature`
3. **Install** dependencies: `npm install`
4. **Test** your changes: `npm run test`
5. **Commit** your changes: `git commit -am 'Add new feature'`
6. **Push** to the branch: `git push origin feature/my-feature`
7. **Submit** a Pull Request

### Development Commands

```bash
npm run dev        # Start dev server
npm run build      # Build for production
npm run type-check # Run TypeScript checks
npm run lint       # Run ESLint
npm run test       # Run tests
```

---

## 📡 SkyOne Agent Documentation

The **SkyOne Agent** is the node-side sidecar that reports to SkyNet. Full agent documentation lives in the [XDC Node Setup](https://github.com/XDCIndia/xdc-node-setup) repo, with the architecture doc mirrored here:

| Document | Description |
|----------|-------------|
| [SkyOne Agent Feature Reference](https://github.com/XDCIndia/xdc-node-setup/blob/main/docs/SKYONE-AGENT.md) | Complete reference: heartbeat, auto-registration, metrics, self-healing, Phase 2 AI |
| [SkyOne Architecture & Data Flow](docs/SKYONE-ARCHITECTURE.md) | ASCII diagrams: lifecycle, data flow, decision trees, fleet topology, API surface |

---

## 🔗 Related Projects

| Project | Description | Link |
|---------|-------------|------|
| **XDC Node Setup** | Node deployment toolkit (CLI, scripts, Docker) | [GitHub](https://github.com/XDCIndia/xdc-node-setup) |
| **XDC Gateway** | Enterprise RPC infrastructure | [gateway.xdc.network](https://gateway.xdc.network) |
| **XDC SkyNet** | Dashboard + API platform (this repo) | [xdc.openscan.ai](https://xdc.openscan.ai) |

---

## 📄 License

MIT License. See [LICENSE](LICENSE) for details.

---

## 🙏 Acknowledgments

- [XDC Foundation](https://www.xdc.org/) for the XDC Network
- All contributors and community members
- The broader blockchain infrastructure community

---

<div align="center">

**Built for network owners. By network builders.**

*XDC SkyNet — Own Your Network.*

[🌐 Live Dashboard](https://xdc.openscan.ai) • [📚 Documentation](docs/) • [💬 Discord](https://discord.gg/xdc)

</div>

