# SkyNet workspace UX revamp

Issue: [#1238](https://github.com/XDCIndia/SkyNet/issues/1238). Starting point: `/stats?net=2040` at commit `bb9b87a`. Review date: 2026-11-03.

## What

Apply one workspace to all 73 page routes: 56 canonical static pages, 12 alternate static views, and five dynamic detail routes. Each route gets a breadcrumb, a short task description, shared typography, consistent surfaces, visible keyboard focus, and access to the page directory. Public reports retain a smaller shell without the operator sidebar or its polling.

The directory exposes all 68 static destinations. Dynamic detail routes open through their existing node, validator, or report links. Existing page functions remain in place. This is a shared UX redesign across every route, with a deeper content-order redesign of live stats; it is not a rewrite of every page's business logic.

On live stats, select a chain, read health, inspect nodes, then review consensus and blocks. Keep every section mounted. Put the client matrix behind a labeled disclosure beside the node table. Clear the old benchmark value when the chain changes, and render it only when its chain ID matches the selection.

## Why

The live Net2040 view combines navigation, network scope, dense measurements, and diagnostics in a long page. The separate v2 shell adds another navigation model. Some routes have no shared context, while several pages repeat the shell. An always-live decoration can also imply a connection that has not been measured.

The new root shell removes duplicate navigation, gives every route a clear purpose, and keeps common actions in a stable place. Mainnet reference metrics sit in a labeled disclosure. They do not appear as the selected chain's mobile status. Task groups use clear names: Monitor, Respond, Analyze, Operate, and Explore.

## 80% of the way to ASD-STE100

Use this phrase as a writing direction, not a compliance score or certification. The official [ASD-STE100 Issue 9](https://www.asd-ste100.org/assets/files/ASD-STE100_ISSUE9.pdf) includes rules and a controlled dictionary that this change does not fully audit.

- Start guidance with a verb: Select, Check, Inspect, Review, Open.
- Use short sentences and one action per sentence.
- Use the same name for the same view.
- State the next useful action.
- Keep domain terms such as validator, consensus, and TPS when precision needs them.
- Keep missing measurements distinct from zero, success, or failure.

These rules apply to the new task descriptions and navigation copy. Existing specialist diagnostics and translations are not claimed to have a complete STE or localization review.

## Diagrams

```mermaid
flowchart TD
  Root[Root layout] --> Shell[Shared workspace]
  Shell --> Operator[Operator pages]
  Shell --> Public[Public reports]
  Operator --> Existing[Existing page functions]
  Public --> Existing
  Shell --> Directory[Searchable page directory]
```

The context guard makes retained page-level `DashboardLayout` wrappers transparent. There is one main landmark and one operator sidebar. The status and snapshots pages keep their own main landmark.

## Images

The before image is an observation of the live site. After images render the implemented React components in a local fixture harness. The harness replaces Next navigation, HTTP, and WebSocket inputs. Its data is illustrative; it does not verify production telemetry, authorization, or mutation flows. The fixture banner makes this distinction visible on desktop. The mobile image uses a 390-pixel iframe in the same harness.

| View | Evidence |
| --- | --- |
| Before: live Net2040 | [Open image](images/stats-before.jpg) |
| After: dark stats | [Open image](images/stats-after.jpg) |
| After: light stats | [Open image](images/stats-light.jpg) |
| After: page directory | [Open image](images/page-directory.jpg) |
| After: mobile stats | [Open image](images/stats-mobile.jpg) |

![Implemented dark stats view with fixture data](images/stats-after.jpg)

![Searchable page directory](images/page-directory.jpg)

## Prompt

> Revamp SkyNet as one network operations workspace. Start with `/stats?net=2040`. Make every current page reachable and give it clear task guidance. Preserve domain logic and the distinction between measured, stale, and unmeasured data. Use concise language, dark and light themes, responsive layouts, and keyboard access. Show implementation evidence and state validation limits. Do not describe sample data as live production data.

## Workflow

1. Inventory the actual page routes and inspect the live stats view.
2. Add route metadata and the root workspace shell.
3. Update shared navigation, states, spacing, and themes.
4. Restructure live stats without changing data subscriptions or verdict rules.
5. Bring v2 into the shared shell and remove animation-dependent visibility.
6. Check route coverage, rendering, keyboard behavior, and mobile layout.
7. Open the issue-linked PR for repository CI and maintainer review.

## Loop

```mermaid
flowchart TD
  Observe[Observe a task] --> Change[Change the UX]
  Change --> Check[Check behavior and evidence]
  Check --> Pass{Task works?}
  Pass -->|No| Observe
  Pass -->|Yes| Review[Submit for review]
```

The review caught and fixed a consumed Escape key in the search input, retained v2 opacity rules that depended on removed animations, and the ambiguous mainnet number in the mobile header.

## Graph

```mermaid
flowchart TD
  Select[Chain selection] --> URL[URL net parameter]
  URL --> Socket[Existing scoped subscription]
  Select --> Request[Benchmark request]
  Request --> Guard{Response chain matches?}
  Guard -->|Yes| Value[Show measured TPS]
  Guard -->|No| Missing[Show no measurement]
```

No synthetic measurements are added to production code. Existing charts and verdict builders keep their data sources and rules. The fixture harness is excluded from the PR.

## Layout

| Area | Behavior |
| --- | --- |
| Desktop sidebar | 244 pixels; 76 pixels when collapsed; one active route |
| Page header | Breadcrumb, task description, next-view link, directory, table spacing control |
| Mobile | Existing menu drawer, stacked controls, contained table scrolling, one-column directory |
| Stats | Health → Nodes → Consensus → Blocks; sticky section links |
| Client coverage | Labeled disclosure below node records |
| Shared states | Consistent empty/error surfaces; valid single-element link actions |
| v2 | Shared navigation, surfaces, readable small labels, visible content without entry animations |
| Public reports | Shared context; no operator search, banner, or sidebar polling |

## Flow

Open live stats → select a chain → check health → inspect a node → use the next-view link or page directory. Search pages by task words. Close the directory with Escape or its close button; focus returns to All pages. Table spacing can be compact or comfortable and is saved in local storage.

## Validation

| Check | Result |
| --- | --- |
| Focused workspace and navigation tests | 34 passed across five files |
| Broader component regression run | 345 passed; one pre-existing failure across 45 files |
| Pre-existing failure verification | The unchanged baseline also fails `stats-charts.test.tsx:68`: the test expects `No fresh blocks reported on`, while the component says `No fresh blocks reported in the last hour` |
| Targeted TypeScript check | Passed for changed TS/TSX files and their imported dependencies |
| Lint on changed TS/TSX files | No errors; 252 design-token warnings remain, mainly retained v2 inline styles |
| Fixture production bundle | Vite build passed; this is not a Next.js production build |
| Browser checks | Chain selection and URL, scoped TPS, page search, Escape and focus return, sidebar collapse, dark/light appearance, mobile navigation and overflow |

Run the focused suites from `dashboard`:

```sh
npx vitest run __tests__/lib/workspace-pages.test.ts __tests__/components/workspace-layout.test.tsx __tests__/components/sidebar.test.tsx __tests__/components/v2-layout-image.test.ts __tests__/components/v2-layout-link.test.ts
```

The local checkout contains the frontend and required dependencies, not the complete backend source tree. A full Next.js build, the full backend suite, and live mutation flows were not run locally. Repository CI and a real staging smoke test are still required before merge. Every route has automated metadata coverage; not every page-specific workflow received a browser test. Reduced-motion styles are implemented, but a full accessibility audit has not been completed.

## summary

One shared workspace now covers all existing routes. Live stats has a clear task order, explicit chain scope, and a reachable node table. The page directory makes less common tools easier to find. Review the screenshots with their fixture limitation, run full CI, then smoke-test real read and write flows before release.

## Route coverage

The table below lists the repository's 73 page routes. Shared layout coverage is not a claim that each page's business workflow was manually exercised.

| Route | Task group | Page context |
| --- | --- | --- |
| `/` | Monitor | Overview |
| `/admin/jobs` | Operate | Background jobs |
| `/alerts` | Respond | Alerts |
| `/alerts/broadcasts` | Respond | Broadcasts |
| `/analytics` | Analyze | Analytics |
| `/analytics/correlate` | Analyze | Metric correlation |
| `/benchmarks` | Explore | Network benchmarks |
| `/clients` | Analyze | Client versions |
| `/clients/diversity` | Analyze | Client diversity |
| `/dashboard/consensus` | Analyze | Consensus |
| `/dashboard/multi-client` | Analyze | Client comparison |
| `/developers` | Explore | Developers |
| `/economics` | Analyze | Economics |
| `/errors` | Respond | Error inbox |
| `/executive` | Analyze | Executive overview |
| `/explorer` | Explore | Explorer |
| `/fleet` | Monitor | Fleet |
| `/fleet/logs` | Analyze | Fleet logs |
| `/incidents/replay` | Respond | Incident replay |
| `/issues` | Respond | Issues |
| `/localnet` | Monitor | Local network |
| `/marketplace` | Explore | Marketplace |
| `/masternodes` | Monitor | Masternodes |
| `/masternodes/[address]` | Monitor | Masternode details |
| `/masternodes/calculator` | Explore | Rewards calculator |
| `/masternodes/scorecard` | Monitor | Validator health |
| `/network` | Monitor | Network overview |
| `/network/consensus` | Analyze | Network consensus |
| `/network/decentralization` | Explore | Decentralization |
| `/network/indexer` | Analyze | Indexer health |
| `/network/ingest` | Analyze | Data ingestion |
| `/network/upgrades` | Explore | Network upgrades |
| `/node-scanner` | Operate | Node scanner |
| `/nodes` | Monitor | Nodes |
| `/nodes/[id]` | Monitor | Node details |
| `/nodes/benchmark` | Analyze | Node benchmark |
| `/onboarding` | Operate | Get started |
| `/oncall` | Respond | On call |
| `/peers` | Monitor | Peers |
| `/peers/census` | Analyze | Peer census |
| `/peers/healthy` | Analyze | Healthy peers |
| `/peers/intelligence` | Analyze | Peer intelligence |
| `/portfolio` | Monitor | Portfolio |
| `/register` | Operate | Register a node |
| `/runbooks` | Respond | Runbooks |
| `/security` | Operate | Security |
| `/security/scorecard` | Analyze | Security scorecard |
| `/share/[token]` | Explore | Shared report |
| `/skyone` | Analyze | SkyOne |
| `/sla` | Analyze | Service levels |
| `/snapshots` | Operate | Snapshots |
| `/stats` | Monitor | Live stats |
| `/stats/block` | Explore | Block details |
| `/status` | Monitor | Service status |
| `/token-unlocks` | Explore | Token unlocks |
| `/tools` | Operate | Operator tools |
| `/treasury` | Operate | Treasury watch |
| `/upgrades` | Operate | Upgrade planner |
| `/v2` | Monitor | Overview |
| `/v2/alerts` | Respond | Alerts |
| `/v2/analytics` | Analyze | Analytics |
| `/v2/fleet` | Monitor | Fleet |
| `/v2/issues` | Respond | Issues |
| `/v2/masternodes` | Monitor | Masternodes |
| `/v2/multi-client` | Analyze | Client comparison |
| `/v2/network` | Monitor | Network overview |
| `/v2/nodes` | Monitor | Nodes |
| `/v2/nodes/[id]` | Monitor | Node details |
| `/v2/nodes/benchmark` | Analyze | Node benchmark |
| `/v2/peers` | Monitor | Peers |
| `/v2/register` | Operate | Register a node |
| `/validator/[address]/scorecard` | Monitor | Validator scorecard |
| `/war-room` | Respond | Consensus war room |
