# XDC SkyNet - Comprehensive Guide

> **Project:** XDC SkyNet (formerly XDCNetOwn)  
> **Repository:** `C:\Users\SEJAL MUKANE\Desktop\XDC\SkyNet`  
> **Purpose:** Mission control and operational intelligence platform for XDC Network node operators  
> **Live Dashboard:** https://xdc.openscan.ai  
> **License:** MIT

---

## 1. Project Description & Architecture

### 1.1 What is XDC SkyNet?

**XDC SkyNet** is a **dashboard + API platform** built for owners and operators of the XDC Network. It is best described as **"Datadog meets Blockchain Infrastructure"** — a purpose-built monitoring, fleet management, and incident-response platform for XDC nodes.

It is **NOT** a node deployment or setup toolkit. It assumes you already have an XDC node running (deployed via the separate **XDC Node Setup** repository) and provides the observability layer on top.

### 1.2 What It Does

| Capability | Description |
|------------|-------------|
| **Fleet Management** | Monitor 1 to 1,000+ nodes from a single screen. |
| **Node Diagnostics** | Root-cause analysis in under 60 seconds. |
| **Network Intelligence** | Geographic distribution, latency, peer graphs, client versions. |
| **Incident Detection** | Auto-detected anomalies with severity and instant alerts. |
| **Automated Issue Pipeline** | Deduplicates issues, generates fix scripts, creates GitHub issues. |
| **REST API** | Full-featured API for automation and third-party integrations. |
| **Real-Time Updates** | WebSocket / Socket.IO push for live dashboards. |
| **Masternode Monitoring** | Epoch tracking, validator leaderboards, consensus health scoring. |
| **Multi-Client Support** | Normalizes metrics from Geth, Erigon, Nethermind, Reth, and XDC PR5 clients. |
| **Security Auditing** | Exposed RPC/port scanning, validator contract audits. |
| **Upgrade Orchestration** | Plan, review, execute, and rollback fleet-wide client upgrades. |

### 1.3 Core Architecture

SkyNet runs as **two independent Node.js processes** that share a single PostgreSQL database:

```
 Port 3005                              Port 3006
 ┌──────────────────────────┐           ┌──────────────────────────┐
 │   Next.js Dashboard      │◄─────────►│   WebSocket Server       │
 │   (dashboard/app/)       │           │   (dashboard/ws-server.ts)│
 │                          │           │                          │
 │   • REST API routes      │           │   • Pushes live metrics  │
 │   • Server-side pages    │           │     updates to browsers  │
 │   • Fleet / alerts UI    │           │   • Reads from Postgres  │
 └────────────┬─────────────┘           └──────────────────────────┘
              │
              ▼
 ┌──────────────────────────┐
 │   PostgreSQL (skynet     │
 │   schema) — shared by    │
 │   both processes         │
 └──────────────────────────┘
```

In **development**, run each process separately:

```bash
cd dashboard && npm run dev   # Next.js on :3005
cd dashboard && npm run ws    # WebSocket on :3006
```

In **production**, both are managed by `pm2` using `dashboard/ecosystem.config.js`.

### 1.4 High-Level System Architecture

```
┌──────────────────────────────────────────────────────────────────────────┐
│                          XDC SkyNet Architecture                          │
├──────────────────────────────────────────────────────────────────────────┤
│                                                                           │
│  ┌─────────────────┐  ┌─────────────────┐  ┌─────────────────┐           │
│  │   Web Dashboard │  │   Mobile App    │  │   Public API    │           │
│  │   (Next.js 15)  │  │   (React Native)│  │   (REST + WS)   │           │
│  └────────┬────────┘  └────────┬────────┘  └────────┬────────┘           │
│           │                    │                    │                    │
│           └────────────────────┼────────────────────┘                    │
│                                ▼                                         │
│  ┌─────────────────────────────────────────────────────────────┐        │
│  │                    API Gateway (Node.js)                     │        │
│  │  ┌─────────────┐  ┌─────────────┐  ┌─────────────────────┐  │        │
│  │  │    Auth     │  │   Rate      │  │   Request Router    │  │        │
│  │  │  (Bearer)   │  │   Limiting  │  │                     │  │        │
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
│  │  │  PostgreSQL │  │    Redis    │  │   Prometheus/       │  │        │
│  │  │  (Metadata) │  │   (Cache)   │  │   Time-Series       │  │        │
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

### 1.5 Data Flow

1. **XDC Nodes** (via SkyOne/Go agents) send heartbeats to the API Gateway.
2. **API Gateway** authenticates requests and applies rate limiting.
3. **Service Layer** processes data, detects anomalies, evaluates alert rules, and triggers notifications.
4. **Data Layer** stores metadata, time-series metrics, incidents, audit logs, and peer snapshots.
5. **Dashboard** queries the data layer and renders visualizations.
6. **Notifications** are sent via Telegram, email, Slack, PagerDuty, or custom webhooks.

### 1.6 Technology Stack

| Layer | Technology |
|-------|------------|
| Frontend | Next.js 15, TypeScript, React 19, Tailwind CSS, ECharts, amCharts, Cytoscape |
| Backend | Next.js API routes, Node.js, Express-style middleware, Socket.IO, WebSocket |
| Database | PostgreSQL 14+ (primary), Redis (cache/pub-sub), ClickHouse (planned time-series) |
| Monitoring | Prometheus, Grafana (optional), custom metric collectors |
| Deployment | Docker, Docker Compose, Kubernetes, pm2 |
| Agents | Go (`agent/main.go`), Bash (`agents/skyone/agent.sh`) |
| ML/Analytics | Python anomaly detector (`ml/anomaly_detector.py`) |

### 1.7 Core Data Model

```sql
-- Registered nodes (fleet)
CREATE TABLE skynet.nodes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(100) NOT NULL UNIQUE,
  host VARCHAR(255) NOT NULL,
  role VARCHAR(20) NOT NULL CHECK (role IN ('masternode','fullnode','archive','rpc')),
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Time-series metrics (collected every 30-60s)
CREATE TABLE skynet.node_metrics (
  id BIGSERIAL PRIMARY KEY,
  node_id UUID REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  block_height BIGINT,
  sync_percent REAL,
  peer_count INT,
  cpu_percent REAL,
  memory_percent REAL,
  disk_percent REAL,
  client_type VARCHAR(50),
  client_version VARCHAR(200),
  chain_data_size BIGINT,
  database_size BIGINT,
  collected_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX idx_metrics_node_time ON skynet.node_metrics(node_id, collected_at DESC);

-- Incidents (auto-detected + manual)
CREATE TABLE skynet.incidents (
  id BIGSERIAL PRIMARY KEY,
  node_id UUID REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  type VARCHAR(50) NOT NULL,
  severity VARCHAR(10) NOT NULL CHECK (severity IN ('critical','warning','info')),
  title VARCHAR(200) NOT NULL,
  description TEXT,
  status VARCHAR(20) DEFAULT 'active',
  detected_at TIMESTAMPTZ DEFAULT NOW(),
  resolved_at TIMESTAMPTZ
);

-- Masternode snapshots
CREATE TABLE skynet.masternode_snapshots (
  id BIGSERIAL PRIMARY KEY,
  address VARCHAR(42) NOT NULL,
  status VARCHAR(20) NOT NULL,
  stake_xdc NUMERIC(30,2),
  voter_count INT DEFAULT 0,
  epoch INT,
  round INT,
  block_number BIGINT,
  collected_at TIMESTAMPTZ DEFAULT NOW()
);
```

---

## 2. Module Descriptions & Backend API Endpoints

This section maps each functional module/page to the backend REST API endpoints it consumes. All endpoints are authenticated with a Bearer token unless otherwise noted.

### 2.1 Home / Fleet Overview

| Aspect | Detail |
|--------|--------|
| **Files** | `dashboard/app/page.tsx`, `dashboard/app/layout.tsx` |
| **Purpose** | Network health banner, active incidents, network stats bar, client/OS distribution, fleet grid/table, bulk node delete. |
| **Backend Endpoints** | `GET /api/v1/fleet/status` — fleet overview with health score and node counts. <br> `GET /api/v1/peers/healthy` — healthy peers for quick reference. <br> `GET /api/v1/network/stats` — network-wide stats (blocks, gas, TPS). <br> `POST /api/v1/nodes/bulk-delete` — delete selected nodes. |

### 2.2 Nodes Module

| Aspect | Detail |
|--------|--------|
| **Files** | `dashboard/app/nodes/page.tsx`, `dashboard/app/nodes/NodesPageContent.tsx` |
| **Purpose** | Paginated list of all registered nodes with filters, stats, and client distribution. |
| **Backend Endpoints** | `GET /api/v1/fleet/status` — list nodes with latest metrics. <br> `GET /api/v1/nodes` — paginated node list with public/private filtering. |

### 2.3 Node Detail Module

| Aspect | Detail |
|--------|--------|
| **Files** | `dashboard/app/nodes/[id]/page.tsx` |
| **Purpose** | Deep-dive into a single node: status, metrics charts, peers, logs, command queue, restart history, peer injection, database growth, and log viewer. |
| **Backend Endpoints** | `GET /api/v1/nodes/{id}/status` — full node status, synced against public RPC. <br> `GET /api/v1/nodes/{id}/peers` — latest peer snapshot and diversity. <br> `GET /api/v1/nodes/{id}/metrics/history?hours=...` — time-series metrics. <br> `GET /api/v1/nodes/{id}/logs` — mock log retrieval. <br> `GET /api/v1/nodes/{id}/commands` — pending remote commands. <br> `POST /api/v1/nodes/{id}/commands` — queue new command. <br> `PUT /api/v1/nodes/{id}` — update node metadata. <br> `GET /api/v1/nodes/{id}/restarts` — restart history. <br> `GET /api/v1/nodes/{id}/peer-injection` — peer injection history. <br> `GET /api/v1/nodes/{id}/database` — database size metrics. <br> `GET /api/v2/nodes/{id}/logs?port=...&tail=200` — streamed log viewer. <br> `POST /api/v2/peers/inject` — inject peers into the node. |

### 2.4 Fleet Management Module

| Aspect | Detail |
|--------|--------|
| **Files** | `dashboard/app/fleet/page.tsx` |
| **Purpose** | Live fleet status, incident panel, and node actions. |
| **Backend Endpoints** | `GET /api/v1/fleet/status` — live fleet overview. <br> `PUT /api/v1/nodes/{id}` — update individual node fields. |

### 2.5 Alerts Module

| Aspect | Detail |
|--------|--------|
| **Files** | `dashboard/app/alerts/page.tsx` |
| **Purpose** | Alert rules, notification channels, active alerts, and alert history. |
| **Backend Endpoints** | `GET /api/v1/alerts/rules` — list alert rules. <br> `GET /api/v1/alerts/channels` — list notification channels. <br> `GET /api/v1/alerts/history` — paginated alert history. <br> `GET /api/v1/alerts/active` — active alerts. <br> `POST /api/v1/alerts/channels/test` — test a channel. <br> `DELETE /api/v1/alerts/rules?id=...` — delete a rule. <br> `DELETE /api/v1/alerts/channels?id=...` — delete a channel. <br> `POST /api/v1/alerts/rules` — create/update a rule. <br> `POST /api/v1/alerts/channels` — create/update a channel. |

### 2.6 Analytics Module

| Aspect | Detail |
|--------|--------|
| **Files** | `dashboard/app/analytics/page.tsx` |
| **Purpose** | Time-series analytics: uptime, peers, blocks, latency, CPU, memory, disk. |
| **Backend Endpoints** | `GET /api/v1/analytics?metric=...&range=...` — time-series analytics data. |

### 2.7 Executive Dashboard Module

| Aspect | Detail |
|--------|--------|
| **Files** | `dashboard/app/executive/page.tsx` |
| **Purpose** | Executive summary of masternode and fleet health. |
| **Backend Endpoints** | `GET /api/v1/masternodes/stats` — aggregate masternode statistics. <br> `GET /api/v1/fleet/status` — fleet health. <br> `GET /api/v1/network/epoch` — epoch progress. |

### 2.8 Explorer Module

| Aspect | Detail |
|--------|--------|
| **Files** | `dashboard/app/explorer/page.tsx` |
| **Purpose** | Masternode/network explorer view. |
| **Backend Endpoints** | `GET /api/v1/masternodes` — live masternode list. <br> `GET /api/v1/network/stats` — network stats. |

### 2.9 Network Module

| Aspect | Detail |
|--------|--------|
| **Files** | `dashboard/app/network/page.tsx` |
| **Purpose** | Network statistics, block times, gas, TPS, epoch progress. |
| **Backend Endpoints** | `GET /api/v1/network/stats` — comprehensive network stats. <br> `GET /api/v1/fleet/status` — fleet status. |

### 2.10 Masternodes Module

| Aspect | Detail |
|--------|--------|
| **Files** | `dashboard/app/masternodes/page.tsx`, `dashboard/app/masternodes/[address]/page.tsx` |
| **Purpose** | Masternode list, status, stake, pagination, and individual masternode detail. |
| **Backend Endpoints** | `GET /api/v1/masternodes/stats` — aggregate stats. <br> `GET /api/v1/masternodes?...` — paginated masternode list. <br> `GET /api/v1/masternodes/{address}` — single masternode detail. <br> `GET /api/v1/masternodes/{address}/node` — match masternode to registered node coinbase. |

### 2.11 Issues Module

| Aspect | Detail |
|--------|--------|
| **Files** | `dashboard/app/issues/page.tsx` |
| **Purpose** | Issue tracking, resolution statistics, daily trends, and manual resolve. |
| **Backend Endpoints** | `GET /api/v1/issues?...` — list issues with summary. <br> `GET /api/v1/issues/resolution-stats` — resolution statistics. <br> `GET /api/v1/issues/trends?days=7` — daily issue trends. <br> `POST /api/v1/issues/{id}/resolve` — mark issue resolved. |

### 2.12 Incidents Replay Module

| Aspect | Detail |
|--------|--------|
| **Files** | `dashboard/app/incidents/replay/page.tsx` |
| **Purpose** | Reconstruct fleet state at a given timestamp for incident analysis. |
| **Backend Endpoints** | `GET /api/v2/fleet/history?...` — time-bucketed fleet health history. |

### 2.13 Node Registration Module

| Aspect | Detail |
|--------|--------|
| **Files** | `dashboard/app/register/page.tsx` |
| **Purpose** | Node registration form and install command generator. |
| **Backend Endpoints** | `POST /api/v1/nodes/register` — register a new node and return API key. |

### 2.14 Security Module

| Aspect | Detail |
|--------|--------|
| **Files** | `dashboard/app/security/page.tsx` |
| **Purpose** | KYC/governance audit, validator security checks, exposed RPC findings. |
| **Backend Endpoints** | `GET /api/security/audit?network=...` — audit validator/governance contracts. <br> `GET /api/security/nodes` — security scan results. |

### 2.15 Node Scanner Module

| Aspect | Detail |
|--------|--------|
| **Files** | `dashboard/app/node-scanner/page.tsx` |
| **Purpose** | Exposed RPC/WS/P2P security scanner. |
| **Backend Endpoints** | `GET /api/security/nodes?network=...&refresh=1` — scan public nodes and report exposures. |

### 2.16 Peers Module

| Aspect | Detail |
|--------|--------|
| **Files** | `dashboard/app/peers/page.tsx`, `dashboard/app/peers/healthy/page.tsx`, `dashboard/app/peers/intelligence/page.tsx` |
| **Purpose** | Peer list, banned peers, GeoIP mapping, WebSocket live updates, peer intelligence. |
| **Backend Endpoints** | `GET /api/peers` — live peers with GeoIP. <br> `GET /api/v1/peers/healthy` — healthy peers with TCP verification. <br> `GET /api/v2/peers/intelligence` — peer graph topology, subnet/ASN diversity, risk analysis. |

### 2.17 SkyOne Launcher Module

| Aspect | Detail |
|--------|--------|
| **Files** | `dashboard/app/skyone/page.tsx` |
| **Purpose** | Launcher to client-specific local monitoring dashboards (Geth, Erigon, Nethermind, Reth). |
| **Backend Endpoints** | None — links to local ports `7070`, `7071`, `7072`, `7073`. |

### 2.18 Upgrades Module

| Aspect | Detail |
|--------|--------|
| **Files** | `dashboard/app/upgrades/page.tsx`, `dashboard/app/upgrades/components/UpgradeProgressPanel.tsx` |
| **Purpose** | Upgrade plans, version drift detection, plan CRUD, and progress monitoring. |
| **Backend Endpoints** | `GET /api/notifications` — list notifications. <br> `POST /api/notifications` — mark notifications read. <br> `GET /api/upgrades` — list upgrade plans. <br> `POST /api/upgrades` — create/update plan. <br> `POST /api/upgrades/review` — check latest Docker version. <br> `GET /api/nodes` — node list for planning. <br> `DELETE /api/upgrades?id=...` — delete plan. <br> `GET /api/upgrades/{id}/progress` — plan progress. <br> `GET /api/upgrades/{id}/logs` — plan logs. <br> `GET /api/upgrades/{id}/audit` — audit trail. <br> `POST /api/upgrades/{id}/execute` — start execution. <br> `POST /api/upgrades/{id}/continue` / `pause` / `resume` / `cancel` — lifecycle controls. |

### 2.19 Multi-Client Dashboard Module

| Aspect | Detail |
|--------|--------|
| **Files** | `dashboard/app/dashboard/multi-client/page.tsx` |
| **Purpose** | Unified view across multiple XDC client implementations. |
| **Backend Endpoints** | `GET /api/v1/nodes?limit=100` — all nodes for client comparison. |

### 2.20 Consensus Dashboard Module

| Aspect | Detail |
|--------|--------|
| **Files** | `dashboard/app/dashboard/consensus/page.tsx` |
| **Purpose** | XDPoS 2.0 consensus monitoring: epoch status, validators, QC stats, gap blocks, health score. |
| **Backend Endpoints** | `GET /api/v1/consensus/epoch-status` — current epoch and gap detection. <br> `GET /api/v1/consensus/validators` — validator list with performance. <br> `GET /api/v1/consensus/qc-stats` — Quorum Certificate stats. <br> `GET /api/v1/consensus/gap-blocks` — missed-turn/gap block tracking. <br> `GET /api/v1/consensus/health-score` — weighted consensus health score. |

---

## 3. Backend Service Layer (Background Processes)

Located in `dashboard/services/`, these services run on the server and either expose endpoints or are invoked by background jobs.

| Service | File | Responsibility | Key API / Function |
|---------|------|----------------|--------------------|
| **Health Checker** | `health-checker.ts` | Polls SkyOne agents and tracks container health, image-tag drift, fires alerts. | Called by cron / background jobs; reads `/api/health` on agents. |
| **Node Discovery** | `node-discovery.ts` | Refreshes poller targets from DB every 5 min; re-resolves stale Docker IPs. | Internal orchestration. |
| **Node Doctor** | `node-doctor.ts` | Generates incident narratives for sync stall, offline, peer drop, divergence, healthy. | Consumed by alert engine. |
| **Peer Mesh** | `peer-mesh.ts` | Builds peer topology, scores edges by latency/reliability, suggests optimal peers. | `POST /api/v2/mesh/optimize` |
| **Scoring Engine** | `scoring-engine.ts` | Computes node grade (A-F) from sync, peers, uptime, resources; leaderboard. | `GET /api/v2/leaderboard`, `GET /api/v2/nodes/{id}/score` |
| **Alert Trigger** | `alert-trigger.ts` | Evaluates alert rules against metrics; sends webhook/telegram/email/slack. | Triggered by `GET /api/v1/alerts/evaluate`. |
| **Optimization Engine** | `optimization-engine.ts` | Records benchmark scores from agents and tracks config improvement. | `POST /api/v2/optimize/score`, `GET /api/v2/optimize/history/{nodeId}` |
| **Background Jobs** | `background-jobs.ts` | Orchestrates alert engine, divergence detector/resolver, node discovery, health checker, invalid-ancestor detector. | Server-init scheduler. |
| **Unified Telemetry** | `unified-telemetry.ts` | Normalizes GP5/geth-xdc, Erigon, Nethermind, Reth heartbeats. | `POST /api/v2/telemetry/push` |
| **ChatOps Bot** | `chatops-bot.ts` | Telegram bot: `/status`, `/node`, `/alerts`, `/score`; pushes critical alerts. | `POST /api/v2/chatops/webhook` |
| **Audit Log** | `audit-log.ts` | Append-only admin action log. | `GET /api/v2/audit` |
| **Compliance Log** | `compliance-log.ts` | Institutional validator audit trail. | Internal / compliance API. |

---

## 4. Complete Backend API Reference

### 4.1 V1 Public API (Primary)

All paths are prefixed with `/api/v1/` and require Bearer token authentication.

#### Node Management

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/v1/nodes/register` | POST | Register a new node and receive a node API key. |
| `/api/v1/nodes` | GET | Paginated list of registered nodes. |
| `/api/v1/nodes/heartbeat` | POST | Generic heartbeat ingest endpoint (agent → SkyNet). |
| `/api/v1/nodes/{id}` | DELETE | Soft-delete a node. |
| `/api/v1/nodes/{id}/status` | GET | Detailed node status, synced against public RPC. |
| `/api/v1/nodes/{id}/heartbeat` | POST | Node-specific heartbeat ingest. |
| `/api/v1/nodes/{id}/commands` | GET, POST, PATCH | Queue, fetch, and update remote commands. |
| `/api/v1/nodes/{id}/database` | GET | Database size metrics and growth history. |
| `/api/v1/nodes/{id}/errors` | GET, POST | Report node errors; creates GitHub issues. |
| `/api/v1/nodes/{id}/logs` | POST | Mock log retrieval. |
| `/api/v1/nodes/{id}/metrics/history` | GET | Time-series metrics history. |
| `/api/v1/nodes/{id}/peer-injection` | GET | Peer injection history. |
| `/api/v1/nodes/{id}/peers` | GET | Latest peer snapshot and diversity counts. |
| `/api/v1/nodes/{id}/restarts` | GET, POST, PATCH | Restart history and auto-heal settings. |
| `/api/v1/nodes/bulk-delete` | POST | Bulk delete nodes and associated data. |
| `/api/v1/nodes/identify` | GET, POST | Node auto-registration/recovery by fingerprint. |
| `/api/v1/nodes/metrics` | POST | Batch Prometheus-style metrics push. |

#### Fleet & Network

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/v1/fleet/status` | GET | Overall fleet health with node counts and incidents. |
| `/api/v1/fleet/overview` | GET | Fleet overview with client diversity and network breakdown. |
| `/api/v1/network/health` | GET | Aggregated network health; stores `network_health` snapshot. |
| `/api/v1/network/stats` | GET | Comprehensive network stats (blocks, gas, TPS, epoch). |
| `/api/v1/network/epoch` | GET | Current epoch/round/block height from external RPC. |
| `/api/v1/network/block-comparison` | GET | Cross-client block hash comparison at a given height. |
| `/api/v1/network/fork-status` | GET | Detects network forks by comparing block hashes across clients. |
| `/api/v1/network/bootnodes` | GET, POST | Lists active bootnodes; accepts bootnodes from SkyOne agent. |

#### Masternodes

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/v1/masternodes` | GET | Live masternode list from XDCValidator contract. |
| `/api/v1/masternodes/{address}` | GET | Detailed info for a single masternode. |
| `/api/v1/masternodes/{address}/node` | GET | Matches masternode address to registered node coinbase. |
| `/api/v1/masternodes/stats` | GET | Aggregate masternode statistics. |

#### Alerts

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/v1/alerts` | GET, POST | List/create incidents and alerts. |
| `/api/v1/alerts/active` | GET, PATCH | Active alerts; acknowledge or resolve. |
| `/api/v1/alerts/channels` | GET, POST, PUT, DELETE | Alert notification channels CRUD. |
| `/api/v1/alerts/channels/test` | POST | Send a test alert via Telegram or webhook. |
| `/api/v1/alerts/evaluate` | GET, POST | Trigger alert rule evaluation. |
| `/api/v1/alerts/history` | GET | Alert history with pagination. |
| `/api/v1/alerts/notify` | POST | Sends notifications for an incident via configured channels. |
| `/api/v1/alerts/rules` | GET, POST, PUT, DELETE | Alert rules CRUD. |

#### Issues & Incidents

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/v1/issues` | GET | List issues with summary counts. |
| `/api/v1/issues/report` | POST | Report an issue from a node; creates GitHub issue for critical/high severity. |
| `/api/v1/issues/{id}/resolve` | POST | Mark an issue as resolved. |
| `/api/v1/issues/resolution-stats` | GET | Resolution statistics. |
| `/api/v1/issues/trends` | GET | Daily issue trends. |
| `/api/v1/incidents` | GET, POST, PATCH | List/create/update incidents. |
| `/api/v1/incidents/{id}` | PATCH, DELETE | Update or delete a specific incident. |
| `/api/v1/incidents/github` | POST | Escalate incident to GitHub issue via `gh` CLI. |

#### Consensus

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/v1/consensus/epoch-status` | GET | Current XDC epoch, gap period detection, masternode readiness. |
| `/api/v1/consensus/gap-blocks` | GET | Gap block / missed-turn tracking. |
| `/api/v1/consensus/health-score` | GET | Weighted consensus health score. |
| `/api/v1/consensus/qc-stats` | GET | Quorum Certificate statistics. |
| `/api/v1/consensus/validators` | GET | Validator list with performance metrics. |

#### Other V1 Endpoints

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/v1/admin/retention` | GET | Run retention cleanup job (admin secret). |
| `/api/v1/analytics` | GET | Time-series analytics. |
| `/api/v1/gas/price` | GET | Gas price oracle with congestion and prediction. |
| `/api/v1/health` | GET | Comprehensive health check (DB, WebSocket, jobs). |
| `/api/v1/maintenance/cleanup` | POST | Bulk delete old metrics/incidents/peers/alerts/health data. |
| `/api/v1/metrics` | GET | Prometheus-format metrics endpoint. |
| `/api/v1/notifications` | POST | Alert receiver from node agents; creates incidents. |
| `/api/v1/peers/healthy` | GET | Healthy peers with TCP port verification. |
| `/api/v1/rum` | POST | Real User Monitoring ingest for web-vitals. |
| `/api/v1/upgrades/check` | GET | Check latest XDC Docker image version from Docker Hub. |
| `/api/v1/ws` | GET | WebSocket connection info and subscription examples. |

### 4.2 V2 API (Advanced / Telemetry / ChatOps)

All paths are prefixed with `/api/v2/` and require Bearer token authentication.

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/v2/alerts` | GET, POST | List alerts; manually trigger alert engine. |
| `/api/v2/audit` | GET | Paginated audit log with filters. |
| `/api/v2/chatops/webhook` | POST | Telegram bot webhook handler. |
| `/api/v2/costs` | GET | Estimate fleet running costs (storage, bandwidth). |
| `/api/v2/fleet/history` | GET | Time-bucketed fleet health history. |
| `/api/v2/fleet/peers` | GET | Peer connection matrix across fleet nodes. |
| `/api/v2/leaderboard` | GET | Node scoring leaderboard. |
| `/api/v2/mesh/optimize` | POST | Suggest optimal peer sets. |
| `/api/v2/mesh/topology` | GET | Peer mesh topology. |
| `/api/v2/network/health` | GET | Unified fleet health summary. |
| `/api/v2/network/height` | GET | Current network block height. |
| `/api/v2/nodes` | GET | Unified node list with computed status. |
| `/api/v2/nodes/{id}` | GET | Single node detail with metrics history and alerts. |
| `/api/v2/nodes/{id}/actions` | POST | Execute node actions (`restart`, `rollback`, `resync`, `add-peer`). |
| `/api/v2/nodes/{id}/diagnosis` | GET | Return node diagnosis. |
| `/api/v2/nodes/{id}/score` | GET | Return node score. |
| `/api/v2/nodes/benchmark` | GET | Benchmark scores and rankings. |
| `/api/v2/optimize/history/{nodeId}` | GET | Optimization score history. |
| `/api/v2/optimize/score` | POST | Record optimization score. |
| `/api/v2/peers/inject` | POST | Batch peer injection; calls `admin_addPeer` on target node. |
| `/api/v2/peers/intelligence` | GET | Peer graph topology, subnet/ASN diversity, risk analysis. |
| `/api/v2/telemetry` | GET | Endpoint listing. |
| `/api/v2/telemetry/nodes` | GET | List community telemetry nodes. |
| `/api/v2/telemetry/push` | POST | Unified telemetry push. |
| `/api/v2/telemetry/report` | POST | Public telemetry report endpoint (rate limited per IP). |
| `/api/v2/versions` | GET | Client version distribution and upgrade matrix. |
| `/api/v2/watchdog` | GET, POST | List watchdog jobs and record a watchdog ping. |

### 4.3 Top-Level / Internal API Endpoints

These live directly under `/api/` (not versioned) and are used by the dashboard or internal tooling.

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/admin/retention` | POST, GET | Run data retention cleanup; cron compatible. |
| `/api/collector` | GET, POST | Collector status and start/stop control. |
| `/api/cron/cleanup` | POST, GET | Cron-triggered cleanup; requires `CRON_SECRET`. |
| `/api/diagnostics` | GET, POST | List and run diagnostic commands against a node. |
| `/api/export/social-card` | GET | Generate social-card payload from network health. |
| `/api/fleet` | GET | Fleet overview with latest metrics and health score. |
| `/api/fleet/health` | GET | Network health history (24h default, max 7 days). |
| `/api/gateway/[[...path]]` | GET, POST, PUT, DELETE | Unified API gateway; routes to `/api/v1/*`, `/api/collector`. |
| `/api/health` | GET | Checks Prometheus and local RPC health. |
| `/api/incidents` | GET, POST, PATCH | List/create/update manual incidents. |
| `/api/incidents/replay` | GET | Reconstruct fleet state at a given timestamp. |
| `/api/internal/metrics` | GET | Prometheus scrape endpoint for SkyNet's own rate-limit metrics. |
| `/api/metrics` | GET | Prometheus-derived node metrics from local RPC and DB. |
| `/api/nodes` | GET, POST, DELETE | List/register/delete nodes. |
| `/api/nodes/{id}` | GET, PATCH | Single node details and update. |
| `/api/nodes/{id}/metrics` | GET | Historical metrics for a node with time bucketing. |
| `/api/notifications` | GET, PATCH | List and mark notifications as read. |
| `/api/peers` | GET | Live peers with GeoIP lookup and historical stats. |
| `/api/peers/ban` | POST, DELETE | Ban/unban a peer; calls `admin_removePeer` on local RPC. |
| `/api/security/nodes` | GET | Security scanner probing XDC nodes (TCP, RPC, ethstats). |
| `/api/security/audit` | GET | Audit XDC validator/governance contracts via `eth_call`. |
| `/api/upgrades` | GET, POST, PATCH | Upgrade plans CRUD. |
| `/api/upgrades/review` | GET | Check latest Docker Hub version vs. fleet versions. |
| `/api/upgrades/{id}/audit` | GET | Upgrade plan audit logs. |
| `/api/upgrades/{id}/cancel` | POST | Cancel an upgrade plan. |
| `/api/upgrades/{id}/continue` | POST | Continue an upgrade plan. |
| `/api/upgrades/{id}/execute` | POST | Execute an upgrade plan. |
| `/api/upgrades/{id}/logs` | GET | Upgrade plan logs. |
| `/api/upgrades/{id}/pause` | POST | Pause an upgrade plan. |
| `/api/upgrades/{id}/progress` | GET | Upgrade plan progress. |
| `/api/upgrades/{id}/resume` | POST | Resume an upgrade plan. |

### 4.4 Legacy / Standalone API Endpoints

Located in `app/api/v1/` and `src/routes/`.

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/v1/consensus` | GET | Consensus health scoring, trend, masternode leaderboard. |
| `/api/v1/fork` | GET, POST | Fork detection status and manual fork check. |
| `/api/v1/upstreams` | GET, POST | Upstream RPC endpoint status and circuit breaker control. |
| `/api/nodes` (src/routes/exampleRoutes.ts) | — | Express-style example route definitions (not active). |

### 4.5 External Services / RPC Endpoints Called by Backend

Many backend routes call external XDC RPCs, local node RPCs, or third-party services.

| Service | Used By |
|---------|---------|
| **XDC Mainnet RPCs** (`https://rpc.xdcrpc.com`, `https://rpc.xdc.network`, `https://rpc.xinfin.network`, `https://rpc1.xinfin.network`, `https://rpc.ankr.com/xdc`, `https://erpc.xinfin.network`, `https://rpc.xdc.org`, `https://rpc.openscan.ai/50`) | `/api/v1/masternodes`, `/api/v1/network/stats`, `/api/v1/network/epoch`, `/api/v1/fleet/status`, `/api/v1/nodes/{id}/status`, `/api/security/nodes`, `/api/security/audit` |
| **XDC Apothem RPCs** (`https://apothem.xdcrpc.com`, `https://rpc.apothem.network`, `https://erpc.apothem.network`, `https://rpc.openscan.ai/51`) | `/api/v1/network/stats`, `/api/v1/fleet/status`, `/api/security/nodes`, `/api/security/audit` |
| **Local RPC** (`http://127.0.0.1:38545`, `http://127.0.0.1:8989`, `http://localhost:8545`, node-specific `rpc_url`) | `/api/health`, `/api/peers`, `/api/peers/ban`, `/api/diagnostics`, `/api/v1/nodes/{id}/heartbeat`, `/api/v2/nodes/{id}/actions`, `/api/v2/peers/inject`, `/api/v2/fleet/peers` |
| **Prometheus** (`PROMETHEUS_URL`, default `http://127.0.0.1:19090`) | `/api/health`, `/api/metrics`, `/api/v1/metrics` |
| **Docker Hub** (`https://hub.docker.com/v2/repositories/xdcnode/xdc/tags`) | `/api/v1/upgrades/check`, `/api/upgrades/review` |
| **ip-api.com** | `/api/peers`, `/api/security/nodes` |
| **GitHub CLI (`gh`)** | `/api/v1/incidents/github`, `/api/v1/issues/report`, `/api/v1/nodes/{id}/errors` |
| **Telegram / Webhooks** | `/api/v1/alerts/channels/test`, `/api/v1/alerts/notify` |

---

## 5. Relevance with XDC Node Setup Repository

### 5.1 Relationship Summary

**XDC SkyNet is intentionally separate from XDC Node Setup.** The two projects solve complementary problems:

| Project | Role | What It Does |
|---------|------|--------------|
| **XDC Node Setup** | Node Deployment Toolkit | Deploys, configures, and runs XDC nodes (Docker, CLI, scripts). |
| **XDC SkyNet** | Monitoring & Operations Platform | Observes and operates nodes after they are deployed. |

The **SkyOne Agent** is the bridge between the two: it is installed by XDC Node Setup on each node, then reports to SkyNet.

### 5.2 Typical Workflow

```
┌─────────────────┐      ┌─────────────────┐      ┌─────────────────┐
│  XDC Node Setup │  →   │   SkyOne Agent  │  →   │   XDC SkyNet    │
│  (deploy node)  │      │  (report node)  │      │  (monitor node) │
└─────────────────┘      └─────────────────┘      └─────────────────┘
```

1. **Deploy** an XDC node using the **XDC Node Setup** repository.
2. **Install** the SkyOne agent on the node (originally from XDC Node Setup, now also mirrored in `agents/skyone/`).
3. **Auto-register** the node with SkyNet via `POST /api/v1/nodes/register`.
4. **Send heartbeats** every 30–60 seconds to `POST /api/v1/nodes/heartbeat`.
5. **View** the node in the SkyNet dashboard (`/fleet`, `/nodes`).
6. **Receive alerts** and **send remote commands** (restart, update, add peers) from SkyNet back to the agent.

### 5.3 SkyOne Agent Variants

| Agent | Language | Location | Endpoints Used |
|-------|----------|----------|----------------|
| **SkyOne Agent** | Bash | `agents/skyone/agent.sh` | `POST /api/v1/nodes/register`, `POST /api/v1/nodes/heartbeat`, `GET /api/v1/nodes/{id}/status`, `GET /api/v1/peers/healthy?limit=20` |
| **Go Agent (XDCNet Agent v2)** | Go | `agent/main.go` | `POST /api/v1/nodes/heartbeat`, `GET /api/v1/nodes/{nodeId}/commands`, `PATCH /api/v1/nodes/{nodeId}/commands` |

### 5.4 SkyOne Agent Features

- Auto-detects node info (client type, masternode status, OS, security score).
- Verifies genesis hash against mainnet or apothem.
- Auto-injects healthy peers when peer count drops to zero.
- Fetches remote commands from the heartbeat response (`restart`, `update`, `add_peers`).
- Config file: `/etc/xdc-node/skynet.conf`
- State file: `/root/xdcchain/.state/skynet.json`

### 5.5 References to XDC Node Setup in This Repository

| File | Reference |
|------|-----------|
| `README.md` | "XDC SkyNet is **NOT** a node setup toolkit. For deploying XDC nodes, use [XDC Node Setup](https://github.com/AnilChinchawale/XDC-Node-Setup) instead." |
| `README.md` | "Follow the agent installation guide in the [XDC Node Setup](https://github.com/XDCIndia/xdc-node-setup) repository." |
| `docs/SKYONE-ARCHITECTURE.md` | SkyOne agent architecture, data flow, heartbeat lifecycle. |
| `docs/INTEGRATION.md` | XDCNetOwn integration guide using xdc-node-setup. |
| `agents/skyone/README.md` | Bash agent docs and XDC Node Setup origin link. |
| `agents/skyone/agent.sh` | Canonical copy of the agent originally from XDC Node Setup. |

### 5.6 Important Distinction

> **Do not use XDC SkyNet to deploy XDC nodes.** Use [XDC Node Setup](https://github.com/XDCIndia/xdc-node-setup) for deployment, and use **XDC SkyNet** for monitoring, alerting, and operating the deployed fleet.

---

## 6. Related Documentation

| Document | Description |
|----------|-------------|
| `README.md` | Project overview, quick-start, architecture, and API summary. |
| `API.md` | Complete API reference with examples. |
| `docs/SKYNET_ARCHITECTURE.md` | Architecture overview, data model, security, scalability. |
| `docs/ARCHITECTURE.md` | Component details and deployment patterns. |
| `docs/SKYONE-ARCHITECTURE.md` | SkyOne agent architecture and data flow. |
| `docs/INTEGRATION.md` | XDC Node Setup integration guide. |
| `DEPLOYMENT.md` | Production deployment (Docker, Kubernetes, SSL, backups). |
| `docs/DASHBOARD.md` | Dashboard feature guide. |
| `docs/ALERTS.md` | Alert configuration. |
| `docs/XDPOS2-MONITORING.md` | XDPoS 2.0 monitoring details. |
| `docs/XDC_TROUBLESHOOTING_GUIDE.md` | XDC node troubleshooting. |

---

*Document generated from the XDC SkyNet codebase at `C:\Users\SEJAL MUKANE\Desktop\XDC\SkyNet`.*
