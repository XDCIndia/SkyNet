# SkyNet: a focused workspace at `/new`

Review date: 3 November 2026. Baseline: main `66d765ab`, which includes merged PR #1240.

## What

Add a new operator experience under `/new`. Keep the existing default routes and their behavior. Reuse XDC's official assets, blue/white palette, DM Sans body text and Manrope headings. See [XDC brand alignment](XDC-BRAND.md) for provenance.

| Deliverable | Scope |
| --- | --- |
| Native Next.js workspace | Live overview, node list, node investigation and a searchable directory of all existing routes. Reuse existing data readers and data-state contracts. |
| Existing operational tools | Remain at their current routes. The new workspace links to them with supported context. It does not duplicate their permissions or actions. |
| Private Site at `/new` | A separate, labeled sample preview with 20 reusable task templates representing 73 original routes. The previous Site experience stays at its default entry point. |
| This review | Critique, design intent, scope and validation record for the additive change. |

The sample Site is not a live snapshot or a rewrite of every production page. See [native implementation and data boundaries](NEW-WORKSPACE-IMPLEMENTATION.md). Native nodes support search and filters; sorting is demonstrated in the sample preview only.

## Why

The earlier design separated investigations across metric cards. Bring the evidence and next action together.

| Current gap | Evidence in the earlier sample preview | Improvement |
| --- | --- | --- |
| Urgent work sits below charts. | `app.js`, `overview()` places attention after the metric and chart rows. | Lead with the affected-node queue and measurement coverage. |
| Network changes relabel one fixture. | `current()`, `nodeTable()` and `render()` reuse fixed measurements. | Keep the sample scope visible. Show a clear empty state where no scenario is available. Native views use the selected network's existing readers. |
| Node context is lost. | `showNode()` opens a modal; runbook and timeline links omit the node. | Give investigation a durable route and preserve selected-node context where the destination supports it. |
| Alert priority is unclear. | `alertsView()` lists Warning before Critical and omits a direct node link. | Put higher-severity evidence first and make investigation the main action. Keep local acknowledgement separate from recovery. |
| Filters exist as hidden state. | `state`, `render()` and `wirePage()` can retain filters without showing them in the URL. | Show applied filters, result counts and a reset action. Preserve context through navigation. |
| Charts can disagree with their controls. | The period handler updates only `#primary-chart`. | Use one time-window model for each related chart, label and table. Remove unsupported decorative trends. |
| The directory is a long inventory. | `directoryCards()` exposes literal dynamic paths and repeated alternate entries. | Lead with tasks, search and compact rows. Dynamic destinations open an entity selector. Keep every original route discoverable. |
| Mobile hides important evidence. | `styles.css` hides the global sample badge and shrinks several labels to 9–10px. | Keep source labels and action text visible. Use readable evidence rows and comfortable controls. |

These findings describe the preceding sample design, not every production route.

## 80% of the way to ASD-STE100

“80%” is a design target, not a measured compliance score or certification. A formal review needs the full standard and dictionary.

Use short sentences, active voice and one action per instruction. Use the same term for the same fact. Keep necessary terms such as XDC, XDPoS, RPC and chain ID. State why data is missing. Write “This node is behind the chain head. Check whether its height advances.” Do not write “Sync has stopped” unless the evidence supports that conclusion.

## Diagrams

```mermaid
flowchart TD
  A["Read network evidence"] --> B{"Evidence available?"}
  B -->|No| C["Show missing source and next check"]
  B -->|Yes| D{"Affected nodes?"}
  D -->|No| E["Review coverage and trends"]
  D -->|Yes| F["Open node investigation"]
  C --> A
  F --> G["Check evidence and runbook"]
```

Missing evidence is a separate state. It must not become zero, success or a healthy badge.

## Images

These images show the `/new` sample Site. They are not screenshots of the integrated native application with live services.

![New sample workspace on desktop](images/skynet-new-desktop.jpg)

<img src="images/skynet-new-mobile.jpg" width="320" alt="New sample workspace on mobile with readable data scope and investigation actions" />

## Prompt

> Improve SkyNet around an operator's next task. Add the workspace at `/new` and preserve the existing default experience. Retain XDC branding. Show the selected chain, data source and missing evidence before any health claim. Put affected nodes before decorative charts. Carry the node context from evidence to an existing runbook and verification. Keep all routes discoverable. Make filters visible, links durable, mobile text readable and keyboard navigation complete. Keep sample and live data distinct. Reuse existing readers, permissions and operational actions.

## Workflow

| Step | Operator action | Required result |
| --- | --- | --- |
| Select | Choose the network. | The chain and data scope are clear. |
| Observe | Read the queue and coverage. | A measured value or missing-data reason supports each status. |
| Triage | Search and filter affected nodes; sort in the sample preview. | Filters and result count remain visible. |
| Inspect | Open one node. | The URL and heading identify the node; evidence stays in context. |
| Act | Open the appropriate existing tool or runbook. | The destination retains supported context and existing authorization. |
| Verify | Read fresh evidence. | Confirm recovery only when the available measurements support it. |

## Loop

```mermaid
flowchart TD
  A["Inspect node evidence"] --> B{"Enough evidence?"}
  B -->|No| C["Check source or collector"]
  C --> A
  B -->|Yes| D["Follow the approved runbook"]
  D --> E["Read new evidence"]
  E --> F{"Recovery verified?"}
  F -->|No| A
  F -->|Yes| G["Record result and continue monitoring"]
```

Acknowledging an alert records attention. It does not prove that a node recovered. Preview checklists and acknowledgement state must remain explicitly local.

## Graph

Each chart needs a unit, time window, source and data-state label. Related charts and their text summaries must use the same selected window. Provide the values as a table when a visual trend alone is insufficient. Do not turn absent samples into a continuous healthy line. Show counts alongside percentages for client distributions. A static peer illustration must identify itself as an illustration.

## Layout

| Surface | Main information order |
| --- | --- |
| Overview | Compact network/source context → affected-node queue → coverage → trends → recent evidence. |
| Nodes | Search and visible filters → evidence rows → direct investigation action. Preview rows also support sorting. |
| Investigation | Node identity → status evidence and gaps → contextual next checks → existing tool/runbook → verification. |
| Alerts preview | Severity-first queue → reason and affected node → investigate → optional local acknowledgement. |
| Directory | Common tasks → search → compact route inventory with alternate and dynamic destinations explained. |
| Mobile | Persistent scope label, readable stacked evidence, explicit action labels and a keyboard-accessible navigation drawer. |

## Flow

The default experience stays the normal entry point. `/new` is an explicit opt-in workspace with a clear return to the existing dashboard. Existing tools remain directly accessible. New assets, styles and local preview state must be isolated so that the additional experience does not alter the default one.

## Validation

| Check | Result |
| --- | --- |
| Default preservation | All 11 existing Site assets are byte-identical. The only existing native executable changed is `DashboardLayout.tsx`, with an exact `/new` namespace guard. |
| Native checks | 12/12 focused tests pass. Strict TypeScript passes for the new UI, helpers, tests and current WebSocket dependencies. CSS bundling and server-entry/layout-guard syntax pass. |
| Native review fixes | Scope changes reset socket state; search uses a local draft; node return links retain filters; tool search does not leak into node filters; zero/false and reporting gaps remain distinct. |
| Preview coverage | All 20 templates pass browser heading/overflow checks; all 73 routes render in the headless check. |
| Preview interactions | URL filters survive node navigation, reload and back. Runbook/Verification, both chart windows and tables, entity selection, theme persistence and the calculator's 80 XDC case pass. |
| Preview mobile | At 390px, overview and node cards remain visible without document overflow. Menu close returns focus. |
| Not run | Full application build, repository lint/full suite and service-backed native integration. These remain required before merge. |

Preview browser results do not establish native live-service behavior. Record CI capacity or service blockers separately from code failures.

## Summary

Add a focused `/new` experience while preserving the existing default. Prioritize investigation, evidence and context over extra metric cards. Keep the native live workspace, existing tools and sample review Site honest about their scope. No production merge or hosting change is implied by this review.
