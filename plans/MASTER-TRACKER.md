# XDC SkyNet — Master Issue Tracker & Priority Plan

**Generated:** 2026-07-26  
**Repo:** XDCIndia/SkyNet  
**Open Issues:** 195

---

## Executive Summary

| Priority | Count | Theme |
|----------|-------|-------|
| **P0 — Bugs** | 5 | Production bugs breaking functionality |
| **P1 — Security/Infra** | 0 | Security hardening, infra fixes |
| **P2 — Current Phase (2026-h2)** | 10 | Features due this half |
| **P3 — Next Phase (2027-h1)** | 12 | Features due next half |
| **P4 — Future (2027-h2+)** | 100 | Roadmap features |
| **P5 — Backlog** | 68 | Long-term / speculative |

---

## P0 — Bugs (Fix Immediately)

| # | Title | Labels | Age |
|---|-------|--------|-----|
| #451 | Runbook engine: stranded runs, approval races, non-atomic resume | bug, medium, dashboard | 4d |
| #449 | pg pool safety: missing error handlers, no timeouts, baked-in DB creds, interval pileup | bug, high, dashboard | 4d |
| #347 | Webpack Cannot Bundle Node.js Built-ins from ioredis | bug | 56d |
| #346 | PostgreSQL Password Authentication Fails on Container Startup | bug, priority:p0 | 56d |
| #160 | Implement Error Boundaries and Recovery UI for API Failures | bug | 57d |

**Plan:** Launch 5 agents in parallel. These are production bugs with real user impact.

---

## P1 — Security / Infrastructure Hardening

*None currently open.*

---

## P2 — Current Phase (2026-h2) — Features Due Now

| # | Title | Effort | Theme |
|---|-------|--------|-------|
| #728 | Snapshot freshness watchdog for official XDC snapshot endpoints | S | product-infra |
| #727 | Durable webhook delivery: retry queue, HMAC signing, delivery log + replay | M | alerting |
| #725 | SSL certificate & domain expiry monitors | S | product-infra |
| #703 | Explorer/indexer freshness watchdog (xdcscan, blocksscan) | M | explorer-ops |
| #702 | Per-method RPC request analytics + error taxonomy | M | rpc |
| #699 | Agent v2: real host metrics via gopsutil (CPU/mem/disk/IO/bandwidth) | M | metrics-agent |
| #694 | Heartbeat / dead-man's-switch monitors for operator cron jobs | S | alerting |
| #690 | SkyNet self-monitoring: who watches the watcher + public health beacon | M | product-infra |
| #673 | Branding decision record: CertiK Skynet name collision | S | docs |
| #666 | Agent-side store-and-forward buffer for heartbeats/metrics | S | metrics-agent |

**Plan:** Wave 2 after P0. 4-6 agents focusing on small/medium effort items first (#728, #725, #694, #673, #666) then larger ones (#727, #703, #702, #699, #690).

---

## P3 — Next Phase (2027-h1) — Next Half

| # | Title | Effort | Theme |
|---|-------|--------|-------|
| #747 | Cross-chain bridge invariant monitoring (lock/mint parity, reserve backing) | M | security |
| #745 | Privileged-operation monitoring for watched ecosystem contracts | M | security |
| #736 | Duplicate-signing / equivocation detection for masternodes | M | validators |
| #732 | Ingestion dedup/idempotency keys + per-tenant cardinality limits | S | product-infra |
| #726 | Entity label registry for XDC addresses | M | census |
| #705 | Client-version CVE matching and exploitable-build alerting | M | security |
| #698 | Masternode identity registry + voter/delegation breakdown | M | validators |
| #696 | Single-container all-in-one install for solo masternode operators | S | product-infra |
| #693 | Event annotations (change markers) on all metric charts | S | product-infra |
| #686 | TCP port reachability + keyword/response assertions on synthetic checks | S | rpc |
| #668 | Alert flapping detection and hysteresis | S | alerting |
| #641 | Public network status page (auto-generated from consensus telemetry) | M | status-incidents |

**Plan:** Schedule for 2027-h1. Focus on security and validators first (#747, #745, #736, #705, #698).

---

## P4 — Future (2027-h2+) — High-Value Features

### Active Development (Recently Updated)

| # | Title | Notes |
|---|-------|-------|
| #477 | Operator Reward Ledger + Tax Export extensions (P2) | Recently active |
| #474 | Fleet-Wide Multi-Client Divergence Watchdog (P2) | Recently active |
| #461 | CI gates too weak | Infra, recently active |
| #435 | SLA & Compliance Reporting Suite | Recently active |
| #434 | Network Decentralization Index | Recently active |
| #414 | Peer Intelligence Graph | Recently active |

### Feature Themes

| Theme | Issues |
|-------|--------|
| **Validators** | #736, #698, #737, #738, #739, #741, #743 |
| **Security** | #747, #745, #705, #669, #664, #665, #684, #706 |
| **Alerting** | #727, #668, #637, #639, #640, #694, #746, #748, #749, #751, #752 |
| **Analytics** | #671, #674, #675, #676, #677, #678, #689, #757 |
| **API Platform** | #632, #634, #636, #670, #679, #680, #697, #755 |
| **RPC** | #686, #702, #704, #754 |
| **Product Infra** | #666, #673, #681, #682, #683, #685, #690, #692, #693, #696, #728, #732, #734, #735, #756 |
| **Status/Incidents** | #641, #642, #645, #748 |
| **Census** | #644, #646, #647, #677, #726, #750 |
| **Explorer Ops** | #683, #703, #735 |
| **Compliance** | #669 |
| **Design System** | #629, #630, #631, #633, #635, #638 |

---

## P5 — Backlog (68 issues)

Long-term / speculative items. Review quarterly.

---

## Execution Plan

### Wave 1 (Now): P0 Bugs — 5 agents
- #451, #449, #347, #346, #160

### Wave 2 (This Week): P2 Small Effort — 4 agents
- #728, #725, #694, #673

### Wave 3 (This Week): P2 Medium Effort — 4 agents
- #727, #703, #702, #699

### Wave 4 (Next Week): P2 Remaining + P3 Planning
- #690, #666
- Begin P3 scoping

### Wave 5+ (2027-h1): P3 Features
- Security cluster: #747, #745, #705
- Validators cluster: #736, #698
- Infra cluster: #732, #696, #693, #686, #668
- Status: #641

---

## Notes

- All `/stats`-related issues are **closed** as of 2026-07-26.
- The design-system epic (#633 and children) is **closed**.
- CI workflow changes for #447 (sw-syntax gate) are pending push with workflow-scoped token.
- 100+ P4/P5 issues are roadmap items scheduled for 2027-h2 and beyond.

---

*This tracker should be regenerated weekly or after each wave.*
