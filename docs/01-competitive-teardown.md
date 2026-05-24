# XDC SkyNet — Competitive Teardown

> **Author:** Phase 2 deliverable, autoimprove/may14
> **Date:** 2026-05-24
> **Source of truth on SkyNet:** [`README.md`](../README.md), [`SETUP.md`](../SETUP.md), [`dashboard/app/page.tsx`](../dashboard/app/page.tsx)

## 0. What SkyNet actually is (one paragraph)

SkyNet is a self-hostable, MIT-licensed Next.js 14 + PostgreSQL dashboard plus REST/WebSocket API purpose-built for XDC Network operators ([README.md L21, L620–624](../README.md)). Nodes push heartbeats (`blockHeight`, `peerCount`, `cpu/mem/disk`, `clientType`, `chainDataSize`) every 30–60 s via a Bearer-authed API ([README.md L131–164, L253–273 of SETUP.md](../SETUP.md)). The platform auto-detects incidents (sync stalls, peer drops, bad blocks, container crashes), deduplicates them, and can open GitHub issues with suggested fix scripts ([README.md L198–263](../README.md)). The live deployment is at `xdc.openscan.ai`. It is paired with a sidecar called SkyOne and a separate node-setup CLI. It is **not** a node-setup toolkit, **not** a managed RPC, and **not** a block explorer ([README.md L34](../README.md)).

Wedge: **operator-owned fleet observability for XDC, self-hostable, with closed-loop incident → GitHub auto-fix**.

---

## 1. Tier 1 — direct competitors

### 1.1 XDCScan ([xdcscan.com](https://xdcscan.com))
A public block explorer: transactions, blocks, tokens, contract verification. **It does not monitor node fleets, RPC health, or operator metrics** (per the fetched landing page). No alerting product for operators; API plans exist but are unspecified.

- **Better than SkyNet:** authoritative chain-data UX (verified contracts, token charts, account history) — SkyNet does none of this and shouldn't try.
- **SkyNet structurally wins on:** per-operator private fleet state. XDCScan is read-only public data; it has no notion of "your nodes" and no heartbeat pipeline (`/api/v1/nodes/heartbeat`, [README.md L131](../README.md)).

### 1.2 stats.xdc.network (XDC ethstats) ([stats.xdc.network](https://stats.xdc.network))
Ethstats-style public netstats page: 108 masternodes, TPS, block time, country distribution.

- **Better than SkyNet:** complete public-network view at zero setup, no auth — anyone sees all 108 masternodes immediately.
- **SkyNet structurally wins on:** private fleet scoping, alerting, historical drilldown, and incident lifecycle. ethstats is in-memory and has no per-operator dashboards, no incident records (vs SkyNet's `skynet.incidents` table, [README.md L494–497](../README.md)).

### 1.3 Allnodes ([allnodes.com](https://www.allnodes.com))
Managed non-custodial node hosting across 100+ chains. Telegram/Discord/Slack alert bot, address monitoring. **XDC is not listed in their supported chains** (per the fetched page).

- **Better than SkyNet:** zero-ops onboarding. They host the node *for* you — there is nothing to install, no PostgreSQL, no heartbeat agent.
- **SkyNet structurally wins on:** XDC support, self-hosting, and data residency. Allnodes runs your validator on their hardware; SkyNet runs in your DC against your own nodes ([SETUP.md L65–152](../SETUP.md)).

### 1.4 Blockdaemon ([blockdaemon.com](https://blockdaemon.com))
Enterprise node + custody infra for ~12 named chains (Ethereum, Solana, Cardano, Sui, TON, etc.). **XDC is not on the list.** Pricing is sales-gated; some on-prem options exist for signing, not monitoring.

- **Better than SkyNet:** enterprise-grade SOC2/SLA wrapping and a "Chain Watch" push-event product backed by a real ops team.
- **SkyNet structurally wins on:** transparent pricing (MIT, free), XDC-native schema, and self-serve setup in under an hour ([SETUP.md L15–36](../SETUP.md)).

### 1.5 P2P.org ([p2p.org](https://p2p.org))
Validator infra for 40+ networks (ETH, SOL, Cosmos, TRON, etc.). **XDC not listed.** The "Portfolio Dashboard" is for stakers, not operators of their own nodes.

- **Better than SkyNet:** large, audited PoS operator brand — useful if you are *outsourcing* staking.
- **SkyNet structurally wins on:** the user persona — SkyNet is for operators who run their own nodes and want them surfaced ([README.md L8–11](../README.md)); P2P.org is for delegators/custodians who want someone else to.

### 1.6 Rated.network ([rated.network](https://www.rated.network))
Validator performance analytics across ETH, SOL, Avalanche, Cosmos, Polkadot, EigenLayer. APIs for rewards, performance, metadata. **XDC not supported.** Cloud-only, no self-hosted option (per fetched page).

- **Better than SkyNet:** deep multi-chain validator economics (rewards-vs-peer benchmarking, SLA enforcement) — SkyNet has nothing equivalent.
- **SkyNet structurally wins on:** infra-level health (disk %, peer count, chain data size — fields in `nodes[].chainDataSize`, [README.md L386–398](../README.md)). Rated focuses on consensus-layer behavior; SkyNet focuses on machine-layer behavior.

### 1.7 Ethernodes.org ([ethernodes.org](https://ethernodes.org))
Fetch returned 403 (Cloudflare/anti-bot). **Cannot confirm current feature set without manual access.** Historically it is a passive Ethereum-only node distribution map (client share, country share); no per-operator alerts.

- **Likely better than SkyNet (unverified):** breadth of public Ethereum execution-client population data.
- **SkyNet structurally wins on:** XDC scope and per-operator private state (same argument as XDCScan).

### 1.8 Grafana + Prometheus + ethstats (DIY) ([grafana.com](https://grafana.com/grafana/), [grafana.com/oss/prometheus/](https://grafana.com/oss/prometheus/))
The default alternative every serious operator already has. Open source, self-hostable, free for the OSS stack; Grafana Cloud has a 10k-metric free tier.

- **Better than SkyNet:** unlimited custom panels, mature alerting (Alertmanager), giant integration ecosystem, PromQL.
- **SkyNet structurally wins on:** **XDC-aware schema and incident semantics out of the box**. A Prom/Grafana stack tracks `node_cpu_seconds_total` — it has no concept of `sync_stall` at block 89234567 with `recentErrors: ["p2p dial timeout"]` ([README.md L210–229](../README.md)). SkyNet ships that taxonomy on day one; Grafana asks you to build it.

---

## 2. Tier 2 — adjacent threats

### 2.1 Infura ([infura.io](https://www.infura.io))
Managed RPC. Free tier exists; per-call pricing above. **XDC support not confirmed on the homepage** — would need their `/networks` page (not fetched here, flagged as unverified).

- **Better than SkyNet:** if a user only needs RPC access, they don't need to monitor anything — Infura *is* the node.
- **SkyNet structurally wins on:** Infura users have no node to monitor. The instant a customer decides to **own** their RPC for cost, sovereignty, or MEV reasons, SkyNet becomes the natural next purchase.

### 2.2 Alchemy ([alchemy.com](https://www.alchemy.com))
Managed RPC + dev tooling, webhooks, simulation. Free tier, usage-based pricing. **XDC not confirmed** in fetched content.

- **Better than SkyNet:** developer ergonomics around contract debugging and webhook streams.
- **SkyNet structurally wins on:** Alchemy monitors *your app's traffic to their nodes*. It cannot tell you your masternode's disk is at 92% because there is no masternode in the picture.

### 2.3 QuickNode ([quicknode.com](https://www.quicknode.com))
Managed RPC across 84+ chains/140+ networks (XDC not in the named highlights). **Provides a Prometheus exporter + 14-day logs for their managed endpoints.**

- **Better than SkyNet:** Prom-compatible observability is built into the managed offering with zero setup.
- **SkyNet structurally wins on:** QuickNode's exporter monitors QuickNode's endpoints — not your machine. SkyNet covers the host layer (`diskPercent`, `chainDataSize`) that a QuickNode user literally does not have access to.

### 2.4 Tenderly ([tenderly.co](https://tenderly.co))
Smart-contract observability, Virtual TestNets, alerts. **XDC not in supported EVM chains.** No self-hosted option mentioned.

- **Better than SkyNet:** transaction-level simulation and decoded stack traces — best-in-class for app-layer debugging.
- **SkyNet structurally wins on:** node-host concerns. Tenderly watches the contract; SkyNet watches the machine the contract runs on.

### 2.5 Blocknative ([blocknative.com](https://www.blocknative.com))
**Sunsetting.** Their banner states API services wind down June 19, 2026. Team joined Deloitte. Effectively out as a competitive threat.

- **Implication for SkyNet:** a slice of mempool-observability customers will be looking for replacements in 2026 — adjacent opportunity if SkyNet ever ships mempool tracking.

### 2.6 Datadog Infrastructure Monitoring ([datadoghq.com](https://www.datadoghq.com/product/infrastructure-monitoring/))
900+ integrations, per-host pricing, iOS+Android mobile app, custom rules, mature alerting.

- **Better than SkyNet:** everything that is *not* blockchain — APM, RUM, logs, SIEM. Mobile app exists today; SkyNet's is roadmapped to Q3 2026 ([README.md L100](../README.md)).
- **SkyNet structurally wins on:** **zero blockchain integrations.** Datadog has no `geth`/`erigon`/`geth-pr5` integration, no `sync_stall` detector, no XDC chain-head awareness. An operator pays Datadog ~$15/host/month and *still* has to build the blockchain semantics SkyNet ships free.

---

## 3. Side-by-side axes

| Axis | SkyNet | XDCScan | stats.xdc | Allnodes | Blockdaemon | Rated | Prom+Grafana | Infura/Alchemy/QuickNode | Tenderly | Datadog |
|---|---|---|---|---|---|---|---|---|---|---|
| Time-to-first-value | ~30 min (clone + DB) | instant (public) | instant (public) | minutes (hosted) | sales call | hours (API key) | days (DIY) | minutes | minutes | hours |
| Pricing | Free / MIT self-host | Free public; API plans | Free public | Per-node hosting | Sales-gated | Sales-gated | Free OSS / Cloud tier | Per-call | Per-call + tier | Per-host (~$15) |
| Multi-chain | XDC-only by design | XDC-only | XDC-only | 100+ (no XDC) | ~12 (no XDC) | 9 (no XDC) | Any (DIY) | 84+ (XDC unconfirmed) | EVM (no XDC) | All infra |
| Self-hosted | **Yes** | No | No | No | Partial | No | **Yes** | No | No | Agent on host |
| Open source | **MIT** ([LICENSE](../LICENSE)) | No | Unclear | No | No | No | **Apache/AGPL** | No | No | No |
| Data residency | **Operator-owned PG** | N/A | N/A | Allnodes-hosted | BD-hosted | Rated-hosted | **Operator-owned** | Vendor-hosted | Vendor-hosted | Datadog-hosted |
| API depth | REST + WS, batch metrics | API plans (opaque) | None | API exists | Sales | Mature REST | Pull/push exporters | Mature SDKs | Mature SDKs | Mature SDKs |
| Mobile | Q3 2026 roadmap | Web only | Web only | App unclear | Web only | Web only | Grafana app | App | Web only | **Native iOS/Android** |
| Alert channels | Email/SMS/Slack ([README.md L601](../README.md)) | None | None | Telegram/Discord/Slack | Sales | API only | Alertmanager (anything) | Webhooks | In-app + webhook | 30+ channels |
| Custom rules | Heuristic incident types ([README.md L233–240](../README.md)) | None | None | Preset | Unknown | API SLAs | **PromQL** | Limited | Alert expressions | Monitors DSL |

Caveats: Ethernodes returned HTTP 403 and was not fetched. Infura, Alchemy, QuickNode XDC-chain support could not be confirmed from landing pages alone. Blockdaemon and P2P pricing are sales-gated. Treat any claim above with **"unverified"** language if your investor deck cites it.

---

## 4. Verdicts

### 4.1 Positioning statement (one line)

> **SkyNet is the only self-hostable, XDC-native fleet observability platform that closes the loop from heartbeat → incident → GitHub fix in under 60 seconds.**

That sentence is defensible because:
- *self-hostable* eliminates Allnodes, Blockdaemon, Rated, Tenderly, Datadog ([SETUP.md L65–152](../SETUP.md));
- *XDC-native* eliminates Allnodes, Blockdaemon, Rated, Ethernodes, Tenderly (XDC not on any of their chain lists per fetched pages);
- *closes the loop to GitHub fix* eliminates everyone — SkyNet's auto-issue pipeline with suggested `solution_code` scripts ([README.md L250–263, L298–301](../README.md)) is not a feature any competitor ships.

### 4.2 Top 3 features SkyNet MUST ship to defend against the closest competitor

The closest competitor is **DIY Grafana + Prometheus + ethstats** — it is free, open, and already deployed at most serious XDC operators. To stay ahead:

1. **Prometheus-compatible scrape endpoint per node, not just push.** The heartbeat API is push-only ([README.md L109](../README.md)). Operators who already run Prometheus will not migrate; they will *integrate*. Expose `/metrics` in OpenMetrics format so SkyNet becomes additive to their stack, not a replacement.
2. **PromQL-grade custom rule engine.** Today incident types are a hardcoded enum: `sync_stall`, `peer_drop`, `disk_critical`, `rpc_error`, `bad_block`, `container_crash` ([README.md L233–240](../README.md)). That is fine for week one but Grafana lets operators write `rate(xdc_peers[5m]) < 0.1`. SkyNet needs a user-defined rule DSL or it loses the power users.
3. **Mobile app pulled in from Q3 2026 to Q2 2026.** Datadog's mobile app is the single biggest gap on the axes table. For incident response, mobile is not a nice-to-have — pager apps are how ops teams actually live. The `mobile/` directory already exists in the repo; ship a v0.1 that does push + ack only.

### 4.3 The one structural moat no competitor can copy without a rewrite

**The auto-issue → GitHub-fix pipeline.**

Every other observability tool stops at "alert sent." SkyNet alone:

1. receives a typed incident (`type: sync_stall`, severity, full diagnostics — [README.md L210–229](../README.md));
2. deduplicates against a 24h `last_seen` window keyed on `node_id + type + status` ([README.md L242–247](../README.md));
3. analyzes against known patterns and synthesizes a `solution_description` plus runnable `solution_code` script;
4. opens a GitHub issue on the appropriate repo via the `gh` CLI with labels `auto-detected`, severity, type ([README.md L250–263](../README.md)).

For Allnodes/Blockdaemon/Tenderly/Datadog to copy this, they need: (a) typed blockchain incident taxonomy, (b) a fix-script library specific to XDC clients (`geth`, `erigon`, `geth-pr5` — [README.md L451](../README.md)), and (c) tight repo-side integration with the `XDC-Node-Setup` toolkit. That is not a feature — it is a vertically-integrated product line spanning agent + dashboard + setup repo + issue tracker. None of the competitors own all four layers, and they would have to rebuild from scratch to do so.

That is the moat. Defend it by shipping more pattern → fix-script entries and by keeping the SkyOne agent open-source and tightly coupled to the dashboard schema.

---

## 5. Honest unknowns

The following claims in this teardown are **not** independently verified and should be re-checked before going to print:

- Ethernodes feature set (403 on fetch).
- Whether Infura, Alchemy, or QuickNode officially support XDC RPC (homepages don't say either way).
- Blockdaemon and P2P.org actual pricing (sales-gated).
- Whether Allnodes has added XDC since the page was last updated.
- Datadog's *exact* per-host monthly cost — quoted as "~$15" from prior knowledge, not the fetched page.

If any of these turn out differently, the positioning statement still holds, but the top-3 defensive list may need to grow to include "RPC-as-a-service handoff path" for the Infura/Alchemy/QuickNode case.

---

*Word count: ~1,950. Cited URLs above; SkyNet claims cited inline to repo files via relative paths.*
