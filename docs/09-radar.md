# 09 — Competitive Radar (MAGI//ARCHIVE feed)

## Method

- **Source URL:** https://tom-doerr.github.io/repo_posts/feed.xml
- **Last fetched:** 2026-05-24 (feed `<updated>` timestamp: 2026-05-23T13:40:11Z)
- **Window analysed:** 2026-04-24 → 2026-05-23 (30 days)
- **Adjacency rule:** A repo is "Adjacent" only if it overlaps the SkyNet user journey: node/fleet observability, alerting/incident management, validator or blockchain-node monitoring, agent SDK/runtime (where SkyNet's `agent/` Go binary could collide), AI-ops / SRE automation, or incident-to-PR/issue automation. Pure CV, gaming, anime, art-generation, generic LLM coding assistants, and unrelated devtools are marked "Neither" by default.
- **Feed velocity:** 1,371 entries in the 30-day window ≈ **320 entries/week**. Roughly 34% (464/1,371) touch *some* adjacency keyword; only ~25 clear the tightened SkyNet bar below.

## Triage table

| Repo (linked) | Pub date | Adjacent? | Threat / Opp / Neither | One-line reason | Action |
|---|---|---|---|---|---|
| [keephq/keep](https://github.com/keephq/keep) | 2026-04-26 | Yes | Threat | Open-source AIOps + alert manager with 100+ integrations and bi-directional GitHub sync — overlaps SkyNet's auto-issue moat. | File issue: evaluate composing Keep as alert-router upstream of SkyNet incident engine; ship counter-feature `solution_code` differentiator by Q3. |
| [metafab/otel-gui](https://github.com/metafab/otel-gui) | 2026-05-16 | Yes | Opportunity | Zero-config in-memory OTLP trace viewer — drop-in dev/edge UI for the Go agent traces. | File issue: integrate otel-gui as local dev surface for `agent/` traces. |
| [opskat/opskat](https://github.com/opskat/opskat) | 2026-05-05 | Yes | Threat | AI agent that executes SSH/SQL/Redis ops with allow/deny policies — could replicate SkyNet remediation wedge without blockchain context. | Watch. Ship counter-feature: XDC-native `solution_code` with on-chain audit log. |
| [syofyanzuhad/uptime-kita](https://github.com/syofyanzuhad/uptime-kita) | 2026-04-27 | Yes | Opportunity | Modern Laravel/Vue uptime monitor with Telegram/Slack notify; shows public-status-page UX bar. | File issue: benchmark our public status page vs Uptime-Kita; steal UX patterns. |
| [EthicalML/awesome-production-agentic-systems](https://github.com/EthicalML/awesome-production-agentic-systems) | 2026-05-20 | Yes | Opportunity | Curated list of AgentOps/observability/eval stacks (AgentOps, Mem0, MCP, DSPy). | File issue: pick one AgentOps tool to instrument `ml/` anomaly detector before deploy. |
| [opencost/opencost](https://github.com/opencost/opencost) | 2026-04-26 | Yes | Opportunity | K8s + cloud cost monitoring — pairs with fleet observability for total-cost dashboards. | Watch; revisit when Phase 5 multi-client deployment lands. |
| [Lissy93/dashy](https://github.com/Lissy93/dashy) | 2026-05-11 | Yes | Neither | Self-hosted service dashboard with status checks; UI competitor only at homelab tier. | Ignore. |
| [Mostafa-Wahied/portracker](https://github.com/Mostafa-Wahied/portracker) | 2026-05-09 | Yes | Opportunity | Self-hosted port/service discovery — pattern useful for node-discovery worker. | File issue: read source for service-discovery heuristics. |
| [Owloops/updo](https://github.com/Owloops/updo) | 2026-05-02 | Yes | Neither | Single-URL uptime CLI — too narrow for fleet-scale; not a threat. | Ignore. |
| [crossplane/crossplane](https://github.com/crossplane/crossplane) | 2026-05-19 | Yes | Opportunity | Build cloud control planes declaratively — relevant for multi-client deployment automation. | Watch; revisit if we productise multi-tenant SkyNet. |
| [berops/claudie](https://github.com/berops/claudie) | 2026-05-22 | Yes | Opportunity | Multi-cloud K8s fleet manager — pairs well if SkyNet expands to manage runners across clouds. | Watch. |
| [alexbudure/queuedash](https://github.com/alexbudure/queuedash) | 2026-04-30 | Yes | Opportunity | BullMQ dashboard — directly useful since SkyNet background jobs (alert engine, divergence detector) likely run on Bull/BullMQ-style queues. | File issue: integrate QueueDash UI behind dashboard auth. |
| [monitoror/monitoror](https://github.com/monitoror/monitoror) | 2026-05-11 | Yes | Neither | Wallboard for CI + service status; lower fidelity than SkyNet. | Ignore. |
| [Affirmatech/MeshSense](https://github.com/Affirmatech/MeshSense) | 2026-05-11 | Yes | Opportunity | Visualises Meshtastic mesh networks in real time — node-topology UX pattern reusable for XDC validator topology. | File issue: prototype topology view inspired by MeshSense. |
| [janekbaraniewski/openusage](https://github.com/janekbaraniewski/openusage) | 2026-05-14 | Yes | Neither | Terminal dashboard for Claude/Cursor token usage; not fleet ops. | Ignore. |
| [jasonwitty/socktop](https://github.com/jasonwitty/socktop) | 2026-05-18 | Yes | Opportunity | Remote system monitor over WebSocket with rich TUI — same transport SkyNet uses for the agent. | File issue: study its WS heartbeat reconnection logic for `agent/`. |
| [openai/openai-cs-agents-demo](https://github.com/openai/openai-cs-agents-demo) | 2026-05-11 | Yes | Neither | Multi-agent customer-service reference; agent-SDK posture only. | Ignore. |
| [google-research/reasoning-bank](https://github.com/google-research/reasoning-bank) | 2026-05-05 | Yes | Opportunity | Memory-driven self-evolving agent framework — relevant for SkyNet's auto-remediation memory store. | Watch; revisit when `solution_code` library grows. |
| [hyperspaceai/agi](https://github.com/hyperspaceai/agi) | 2026-05-15 | Yes | Neither | P2P AI-training network; node-mesh shape only, no ops overlap. | Ignore. |
| [stainlu/openclaw-managed-agents](https://github.com/stainlu/openclaw-managed-agents) | 2026-05-07 | Yes | Neither | Managed AI-agent framework; orthogonal to fleet observability. | Ignore. |
| [tavily-ai/skills](https://github.com/tavily-ai/skills) | 2026-05-22 | Yes | Opportunity | Search/crawl skills for agents — composable with incident-triage agent if we ship one. | Watch. |
| [grafana/skills](https://github.com/grafana/skills) | 2026-05-22 | Yes | Opportunity | Standardised Grafana skills for AI coding agents — hint that Grafana is moving onto our turf. | Watch; consider publishing a SkyNet-skill pack for the same protocol. |
| [ProjectPhysX/hw-smi](https://github.com/ProjectPhysX/hw-smi) | 2026-05-01 | Yes | Neither | Cross-platform CPU/GPU SMI; node-level only, no fleet semantics. | Ignore. |
| [browser-use/browser-harness](https://github.com/browser-use/browser-harness) | 2026-04-25 | Yes | Neither | Self-healing browser harness for LLMs; not infra ops. | Ignore. |
| [Loriage/Beszel-Swift-App](https://github.com/Loriage/Beszel-Swift-App) | 2026-05-23 | Yes | Neither | iOS client for Beszel server monitoring; UX comp for `mobile/` only. | Watch (mobile UX inspiration). |

The remaining ~1,346 feed entries in the window are dominated by image/video gen, agentic coding wrappers (OpenClaw, Cursor clones), pentesting toolkits, SLAM/CV, and homelab dashboards — none mapped onto the SkyNet user journey at the keyword/description level and were classified "Neither" without entering the table.

## Top 5 — deep cuts

### 1. [keephq/keep](https://github.com/keephq/keep) — Threat

**What it does.** Open-source AIOps + alert-management platform: dedup, correlation, enrichment, GitHub-Actions-style workflow automation, 100+ bi-directional integrations including PagerDuty, Slack, Telegram, Jira, GitHub/GitLab, Prometheus, Grafana, Datadog, K8s/ArgoCD/Flux, and OpenAI/Anthropic/Ollama for AI enrichment ([source](https://github.com/keephq/keep)).

**Why it matters for SkyNet.** SkyNet's documented moat is *heartbeat → typed incident → auto-GitHub-issue with `solution_code`*. Keep already does heartbeat ingestion + correlation + bi-directional GitHub sync + AI enrichment, and it's open source. A small team could fork Keep, add an XDC-RPC adapter, and reach feature parity with the SkyNet wedge in weeks. The remaining defensible piece is *typed-incident → executable remediation* with XDC context (validator-specific runbooks, on-chain attestation of fixes).

**Recommended response.** File a GitHub issue titled "Defend remediation moat vs Keep" and ship two concrete differentiators by Q3 2026: (a) XDC-typed incident schema (validator-stall, masternode-eject, RPC-divergence) absent in Keep, (b) `solution_code` execution receipts written to an XDC contract — Keep cannot replicate this without an on-chain layer.

### 2. [metafab/otel-gui](https://github.com/metafab/otel-gui) — Opportunity

**What it does.** Lightweight zero-config OTLP trace viewer; listens on port 4318, accepts OTLP/HTTP JSON+Protobuf, stores spans in memory with FIFO eviction, serves a Server-Sent-Events UI with waterfall timelines and service maps ([source](https://github.com/metafab/otel-gui)).

**Why it matters for SkyNet.** The Go `agent/` is "not yet deployed". Shipping it without a developer trace surface is a footgun. otel-gui is a 0-config drop-in: pointing the agent's OTLP exporter at it gives instant local traces for heartbeat → ingest → incident flow, no Jaeger/Tempo stack required for dev.

**Recommended response.** File issue: "Add otel-gui to `docker-compose.dev.yml` as default OTLP collector for agent + dashboard". Cost: <1 day. Direct benefit to Phase 7 measured-iteration work.

### 3. [opskat/opskat](https://github.com/opskat/opskat) — Threat

**What it does.** AI-powered desktop tool that executes natural-language ops over SSH, MySQL/Postgres, Redis, MongoDB, Kafka, with policy-based allow/deny lists, pre-approved permission batches, and full audit logging ([source](https://github.com/opskat/opskat)).

**Why it matters for SkyNet.** OpsKat is the closest published analogue to SkyNet's remediation layer. It already solves the *safety* half (policy + audit) that SkyNet still owes the loophole-register. If someone adds a node-discovery layer and a GitHub-issue connector on top of OpsKat, the SkyNet auto-remediation wedge collapses. The remaining defensible asset is again blockchain-native context: validator state machines, XDPoS consensus semantics, and on-chain audit.

**Recommended response.** Watch + extract. Read OpsKat's policy DSL and audit-log schema; port what's compatible into SkyNet's remediation runner as ADR #002. Do *not* depend on it — its license, telemetry, and Mongo dependency make it a poor upstream.

### 4. [EthicalML/awesome-production-agentic-systems](https://github.com/EthicalML/awesome-production-agentic-systems) — Opportunity

**What it does.** Curated list across six categories: agentic frameworks (AutoGen, CrewAI, LangGraph, PydanticAI), agent observability (AgentOps, etc.), agent protocols (MCP, ACP, A2A, UCP), memory (Mem0, Zep, LangMem), agent security (Agentic Radar, promptfoo, Purple Llama), and prompt engineering (DSPy, ChainForge) ([source](https://github.com/EthicalML/awesome-production-agentic-systems)).

**Why it matters for SkyNet.** `ml/` (Python anomaly detector) and the future incident-triage agent both need production-grade observability before they're deployed. SkyNet currently has no AgentOps-style instrumentation. Picking one library from this list — most likely AgentOps or Langfuse — before shipping `ml/` is cheaper than retrofitting after.

**Recommended response.** File issue: "Pick AgentOps stack for `ml/` and any future LLM-backed remediation agent". Block any merge that deploys `ml/` to prod until traces are wired.

### 5. [alexbudure/queuedash](https://github.com/alexbudure/queuedash) — Opportunity

**What it does.** Open-source dashboard for Bull, BullMQ, and Bee-Queue showing job state, retries, failures, and throughput ([source](https://github.com/alexbudure/queuedash)).

**Why it matters for SkyNet.** SkyNet's background jobs (alert engine, divergence detector, node discovery) are the path where most incidents will silently die. The dashboard already exists for Postgres+Redis; QueueDash adds the queue-internals view with ~0 lift if the jobs are Bull/BullMQ-backed. If they're not, this is also the cheapest moment to standardise on BullMQ before the queue choice locks in.

**Recommended response.** File issue: "Confirm queue tech in background jobs; mount QueueDash at `/admin/queues` behind dashboard auth". 1-day task, immediate ops value, defends against the silent-failure loophole already noted in `docs/04-loophole-register.md`.

## What we are NOT watching that we should

- **XDC ecosystem chatter** — MAGI is general AI/dev; it does not surface XDPoS validator drama, XinFin governance posts, or XDC-foundation RFCs. We need a dedicated XDC tracker (GitHub topic `xdc-network`, the XDC forum, XDC-Foundation Telegram).
- **Validator-research papers** — academic work on BFT liveness, PoSV2 attack surfaces, and slashing-condition design is invisible here. Add an arXiv `cs.DC` + `cs.CR` filter for terms `XDPoS`, `staking pool`, `validator selection`.
- **CNCF observability RFCs** — OpenTelemetry SIG-Agent and Prometheus-Operator design docs land on cncf/tag-observability, not GitHub trending; MAGI misses them.
- **Geth/Reth/Besu release notes** — node-client behaviour changes hit SkyNet directly through the RPC adapter and never appear in this feed.
- **Security disclosures** — CVE feeds for Postgres, Redis, Next.js 14, and the Go OTel SDK should sit alongside this radar, not inside it.
- **Customer-side chatter** — GitHub Discussions / Discord posts from existing SkyNet operators are the highest-signal threat-and-opportunity intel and are not in MAGI.
- **Hosted competitors** — Datadog, Better Stack, Checkly, Grafana Cloud product launches are press-release / changelog channels, not OSS-repo feeds.

## Method honesty

- The raw `feed.xml` is 30 MB; I parsed it with streaming XML (`xml.etree.iterparse`) rather than re-fetching per entry, so a row's description is the feed-supplied one-liner, not the live README. The five Top-5 deep cuts each had their README fetched directly to verify claims.
- Adjacency is keyword-driven, then human-filtered. Roughly 464 entries matched broad keywords; only ~25 survived the tight filter. False negatives are possible — repos whose READMEs use idiosyncratic terms (e.g., "shepherd" instead of "monitor") may have been missed.
- I did not fetch individual MAGI post pages (`*.html`) — only the consolidated feed and the five Top-5 repo READMEs.
- Today's date (2026-05-24) is one day after the feed's last update; the feed appears live and healthy, no 404/empty fallback needed.
- "Feed velocity" assumes uniform distribution; in practice MAGI batches multiple times per day, so the per-week number is a directional average, not a SLA.
- The triage table is opinionated. Anyone re-running it on a different week will produce a different shortlist; this is the 2026-04-24 → 2026-05-23 cut only.
