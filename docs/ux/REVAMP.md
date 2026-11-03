# SkyNet workspace UX revamp

Review date: 3 November 2026. Tracks [issue #1239](https://github.com/XDCIndia/SkyNet/issues/1239).

[Open the private design preview](https://skynet-mission-control-anil.anil357668.chatgpt.site). The same static preview is in `dashboard/public/ux-review/`; open `/ux-review/index.html` from a running dashboard. It uses labeled sample data. It does not call production services.

## What

Create one operator workspace across the 73 existing product routes. The production-source change introduces shared design tokens, page discovery, consistent page context and targeted navigation fixes. The separate design preview demonstrates the proposed page families with 20 reusable task templates.

| Surface | Delivered change |
| --- | --- |
| Standard operator pages | Shared shell, toolbar, searchable directory, dark/light tokens, content grid and sidebar alignment. Existing page data and actions remain in place. |
| Stats | Health, Consensus, Nodes and Blocks section links; short task introduction; network-aware navigation and block return link. |
| v2 pages | One standard shell, page context, responsive grid bridge and semantic color tokens. Remove the competing navigation/canvas shell and its unconditional LIVE label. |
| Six standalone operator pages | Shell wrappers for consensus, multi-client, incident replay, node benchmarks, the block inspector and the upgrade planner. |
| Public standalone views | Preserve their focused layouts. Root tokens apply; shared operator chrome is not added. |
| Design preview | All 73 original routes are represented; filters, search, diagnostics, chart ranges, local alert state, registration review and a calculator work with sample inputs. |

This is not a claim that 73 independent production page bodies were rewritten or that their live integrations were verified. Shared treatment is intentionally separated from the richer sample design. The route table below makes that coverage explicit.

## Why

1. Operators need to find the next task without memorizing a long sidebar.
2. A mainnet reference beside chain 2040 data must identify its scope.
3. A selected chain must survive links to routes that accept `net`. Unsupported destinations must not imply a filtered view.
4. A parent and its child must not both look active.
5. Standard and v2 views need one navigation model and readable light/dark states.
6. Missing telemetry must stay unmeasured. A visual refresh must not create false health claims.

Source review used main commit `bb9b87ac358d7a20771bcecb781b616bb0edb328`, all original `page.tsx` paths, shared layouts, the stats data consumers and the live starting URL. The selected chain example is `2040`; the preview values are not a snapshot of production.

## 80% of the way to ASD-STE100

Treat 80% as the requested writing direction, not an assessed score. This work is not certified ASD-STE100 compliance. A formal assessment would require the full rule and dictionary review.

Use short sentences, active voice and one action per instruction. Use the same term for the same thing. Keep established names such as XDC, XDPoS, RPC and chain ID. State the condition, then the action. Explain why data is unavailable instead of substituting zero or a healthy label. Apply this approach to new navigation, help text and review instructions; existing technical copy has not received a complete language audit.

| Instead of | Write |
| --- | --- |
| An anomaly has been detected in synchronization behavior. | This node is behind the chain head. Check its sync progress. |
| No metrics available. | This node has not reported CPU data. Check the collector. |
| Execute remediation. | Open the runbook. Complete the listed checks. |
| LIVE | Use a measured feed state. In the design preview, show Sample data. |

Reference: [official ASD-STE100 FAQ](https://www.asd-ste100.org/STE_faq.html). The rules above are a practical subset and preserve necessary protocol vocabulary.

## Diagrams

```mermaid
flowchart TD
  A["Workspace: network and data context"] --> B["Monitor: health and nodes"]
  A --> C["Respond: alerts and runbooks"]
  A --> D["Analyze: clients and trends"]
  A --> E["Operate: upgrades and tools"]
  B --> F["Entity detail and evidence"]
  C --> F
  D --> F
  F --> E
```

The directory also groups validators, economics, security, overview and alternate views. These are task categories, not new authorization boundaries.

## Images

Desktop and mobile screenshots show the published sample preview, not the live application after the source patch. Both use the chain 2040 sample scenario.

![Desktop design preview](images/skynet-desktop.jpg)

<img src="images/skynet-mobile.jpg" width="320" alt="Mobile design preview with two-column metrics and a block-time chart" />

## Prompt

> Build an operator workspace for SkyNet. Keep every existing route discoverable. Show the selected network and data state before a health claim. Let operators move from a symptom to affected nodes, evidence, a runbook and verification. Use a calm dark/light interface, compact charts, readable tables, keyboard access and a mobile drawer. Use short direct language. Do not turn absent telemetry into zero or success. Keep live production readers intact. Label sample data in the review Site.

## Workflow

| Step | Operator action | Evidence or result |
| --- | --- | --- |
| 1. Select | Choose the network. | Chain ID is visible. Data scope is explicit. |
| 2. Observe | Read health and the reporting coverage. | A measured value, missing-data reason or sample label appears. |
| 3. Triage | Open the affected-node list. | The list keeps the chosen health filter. |
| 4. Inspect | Open the node or block. | Height, client, peer count and source context support the diagnosis. |
| 5. Act | Follow the runbook through existing authorized controls. | The action has a clear review step where required. Preview actions stay local. |
| 6. Verify | Check the same signal again. | Recovery is measured; otherwise, continue investigation. |

## Loop

```mermaid
flowchart TD
  O["Observe a signal"] --> Q{"Enough evidence?"}
  Q -->|No| C["Check collector and coverage"]
  C --> O
  Q -->|Yes| I["Inspect the affected entity"]
  I --> R["Use the runbook"]
  R --> V{"Recovery measured?"}
  V -->|No| I
  V -->|Yes| O
```

## Graph

Charts must state their unit, time window, source and coverage. Do not interpolate missing observations as successful measurements. For client distributions, show both counts and percentages. For topology, distinguish the selected node from a health classification. Offer a text or table view of the same facts.

The sample block-time chart uses a 2-second reference, time labels and 1h/24h/7d controls. Sample client counts total 22. These figures demonstrate the graph design and are not network assertions. Unmeasured economics and service data have an explanatory state.

## Layout

| Layer | Desktop | Mobile |
| --- | --- | --- |
| Navigation | 232px sidebar, 68px collapsed | Drawer and explicit close control |
| Page context | Breadcrumb, network context, page search | Compact title and labeled search button |
| Summary | Four metric cards in the preview | Two columns in the preview |
| Evidence | Chart and distribution side by side | Stacked cards |
| Detail | Sort/filter controls beside table | Controls wrap; wide tables scroll within their panel |
| Interaction | Visible focus, Cmd/Ctrl+K, native dialog in source | Focus moves into the menu and returns after close in preview |

Source tokens now align with the current XDC website: a light canvas, white panels, navy text and royal-blue interaction/chart accents. The official XDC wordmark and self-hosted DM Sans/Manrope fonts are used. Light is the default for new visitors; saved theme preferences and the dark option remain available. See [XDC brand alignment](XDC-BRAND.md) for the reference paths and assets. Status colors also have text labels. `prefers-reduced-motion` suppresses nonessential animation. Existing public layouts and operational controls retain their responsibilities.

## Flow

```mermaid
flowchart TD
  S["Stats: selected chain"] --> N["Review affected nodes"]
  N --> D["Node diagnostics"]
  D --> B["Block or consensus evidence"]
  D --> R["Runbook"]
  B --> R
  R --> V["Verify the signal"]
  V --> S
```

Navigation preserves a positive, safe integer `net` only for verified net-aware targets. Dynamic directory entries open their parent selector rather than invent an entity ID. A block needs a block selection, so the general directory entry returns to Stats first.

## Validation and merge gate

| Check | Result |
| --- | --- |
| Static preview route traversal | 73/73 original routes rendered a page heading; no Page not found or desktop document overflow. |
| Core preview interactions | Affected-node filtering, diagnostics, command search and calculator checked. 1,000 XDC at 5% for 365 days with 10 XDC costs produced 50 gross and 40 net. These are user assumptions, not protocol estimates. |
| Mobile preview | 390px viewport checked. Closed menu is outside the accessibility tree. Menu focus, route navigation and no document-wide overflow checked. |
| Navigation unit tests | 5/5 passed: valid/invalid chain params, dynamic destinations, active route matching and route inventory. |
| Focused TypeScript | New toolbar and navigation utility passed strict checking. |
| Syntax and patch hygiene | Changed/new TSX syntax, static JavaScript syntax and whitespace checks passed. |
| Full production build, lint and suite | Not run. This environment has a connector-fetched source subset, not a complete service checkout. |
| Live integration and source visual regression | Not run. Requires the full application, configured Postgres/Redis and collectors where applicable. |

Before marking the PR ready: run the repository's lint, type-check and full test commands; build the dashboard; smoke test chain 2040 Stats, block return links, v2 pages, the six new layout wrappers, public standalone views, auth-sensitive actions and both themes. Check nested landmarks, scrolling and mobile focus in the integrated source app. Review all 73 routes with real data states.

Rollback: revert the UX commit. No database migration, API contract or production-hosting change is part of this work. Feature flag: N/A. The review preview is isolated under `/ux-review/`.

## Summary

A private runnable design aligned with XDC, a source-level shared workspace and a full route inventory are ready for review. The preview is sample-backed. The source retains existing data consumers. Integration validation remains the gate to merge.

## Route coverage

The 73 rows below are the original product pages. `/pages` is the newly added discovery page. “Shared” means common shell/tokens; “v2” means common shell plus visual bridge; “Public” means root tokens with its standalone layout; “Wrapper” means a newly added operator shell. Every row has a sample template in the preview.

| Route | Task | Preview template | Source treatment |
| --- | --- | --- | --- |
| `/` | Mission control | overview | Shared |
| `/admin/jobs` | Background jobs | operations | Shared |
| `/alerts` | Alert inbox | alerts | Shared |
| `/alerts/broadcasts` | Broadcasts | operations | Shared |
| `/analytics` | Analytics | analytics | Shared |
| `/analytics/correlate` | Metric correlation | analytics | Shared |
| `/benchmarks` | Network benchmarks | analytics | Shared |
| `/clients` | Client versions | clients | Shared |
| `/clients/diversity` | Client diversity | clients | Shared |
| `/dashboard/consensus` | Consensus monitor | consensus | Wrapper |
| `/dashboard/multi-client` | Client comparison | clients | Wrapper |
| `/developers` | Developer access | tools | Shared |
| `/economics` | Network economics | economics | Shared |
| `/errors` | Application errors | logs | Shared |
| `/executive` | Executive overview | analytics | Shared |
| `/explorer` | Block explorer | blocks | Shared |
| `/fleet` | Fleet management | nodes | Shared |
| `/fleet/logs` | Fleet logs | logs | Shared |
| `/incidents/replay` | Incident replay | replay | Wrapper |
| `/issues` | Issues | alerts | Shared |
| `/localnet` | Local networks | nodes | Shared |
| `/marketplace` | Service marketplace | tools | Shared |
| `/masternodes` | Masternodes | validators | Shared |
| `/masternodes/[address]` | Masternode details | node | Shared |
| `/masternodes/calculator` | Rewards calculator | calculator | Shared |
| `/masternodes/scorecard` | Validator health | validators | Shared |
| `/network` | Network health | network | Shared |
| `/network/consensus` | Consensus health | consensus | Shared |
| `/network/decentralization` | Decentralization | network | Shared |
| `/network/indexer` | Indexer health | operations | Shared |
| `/network/ingest` | Data ingestion | operations | Shared |
| `/network/upgrades` | Fork schedule | upgrades | Shared |
| `/node-scanner` | Node scanner | tools | Shared |
| `/nodes` | Nodes | nodes | Shared |
| `/nodes/[id]` | Node details | node | Shared |
| `/nodes/benchmark` | Node benchmarks | analytics | Wrapper |
| `/onboarding` | Get started | register | Shared |
| `/oncall` | On-call schedule | operations | Shared |
| `/peers` | Peer network | network | Shared |
| `/peers/census` | Peer census | network | Shared |
| `/peers/healthy` | Healthy peers | nodes | Shared |
| `/peers/intelligence` | Peer intelligence | network | Shared |
| `/portfolio` | Portfolio | economics | Shared |
| `/register` | Register a node | register | Shared |
| `/runbooks` | Runbooks | runbooks | Shared |
| `/security` | Security audit | security | Shared |
| `/security/scorecard` | Security scorecard | security | Shared |
| `/share/[token]` | Shared view | overview | Public |
| `/skyone` | SkyOne agents | nodes | Shared |
| `/sla` | Service reliability | analytics | Shared |
| `/snapshots` | Chain snapshots | operations | Public |
| `/stats` | Network overview | overview | Shared |
| `/stats/block` | Block details | blocks | Wrapper |
| `/status` | Service status | operations | Public |
| `/token-unlocks` | Token unlocks | upgrades | Shared |
| `/tools` | Operator tools | tools | Shared |
| `/treasury` | Treasury watch | economics | Shared |
| `/upgrades` | Upgrade planner | upgrades | Wrapper |
| `/v2` | Mission control · v2 | overview | v2 |
| `/v2/alerts` | Alert inbox · v2 | alerts | v2 |
| `/v2/analytics` | Analytics · v2 | analytics | v2 |
| `/v2/fleet` | Fleet management · v2 | nodes | v2 |
| `/v2/issues` | Issues · v2 | alerts | v2 |
| `/v2/masternodes` | Masternodes · v2 | validators | v2 |
| `/v2/multi-client` | Client comparison · v2 | clients | v2 |
| `/v2/network` | Network health · v2 | network | v2 |
| `/v2/nodes` | Nodes · v2 | nodes | v2 |
| `/v2/nodes/[id]` | Node details · v2 | node | v2 |
| `/v2/nodes/benchmark` | Node benchmarks · v2 | analytics | v2 |
| `/v2/peers` | Peer network · v2 | network | v2 |
| `/v2/register` | Register a node · v2 | register | v2 |
| `/validator/[address]/scorecard` | Public validator scorecard | validators | Public |
| `/war-room` | Consensus war room | consensus | Shared |
