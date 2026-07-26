# Issue #479 Execution Plan — Consolidate XDCStats (ethstats) into SkyNet

Source issue: https://github.com/XDCIndia/SkyNet/issues/479
Plan type: swarm-orchestrated implementation of the issue's T1–T16 DAG, with corrections from a full code fact-check (2026-07-25).

## Fact-check corrections to the issue (verified against code)

1. **Migration 009 target table** — `009_heartbeat_schema_drift.up.sql:24-43` adds `ipv4`/`chain_id`/`client_type` to `skynet.node_metrics`, **not** `skynet.nodes`. `nodes.ipv4`/`client_type` come from stray `dashboard/migration_add_node_metadata.sql`; `nodes.chain_id` has **no migration at all**.
2. **Schema drift (blocking)** — `upsertEthstatsNode` and the heartbeat route write ≥8 `skynet.nodes` columns (`chain_id`, `network`, `coinbase`, `block_height`, `block_hash`, `peer_count`, `status`, `last_seen`, `last_heartbeat`) that no numbered migration creates. Fresh-DB replay of 001→023 crashes the ethstats upsert. T1 must close this drift.
3. **Test path** — `dashboard/__tests__/lib/ethstats-ingest.test.ts` (not `dashboard/lib/__tests__/...`). Suite is real: ~40 vitest cases.
4. **PeerMapChart is echarts** (`dashboard/components/PeerMapChart.tsx` + local `/world.json`). `@amcharts/amcharts5(-geodata)` is installed but unused — dead dependency.
5. **WS contract gap** — client `WebSocketMessage` union (`dashboard/lib/hooks/useWebSocket.ts:6`) omits `auth_required`/`auth_success` that `ws-server.ts` already sends. Fix alongside T6/T7.
6. **Feature overlap** — `/network` already shows best block/avg block time/gas/difficulty/epoch/tps/recent blocks; `/node-scanner` already shows an ethstats table fed by a scraper of hardcoded `ws://45.82.64.150:3000`. Resolved: `/stats` = live ethstats view, `/network` stays aggregate analytics, node-scanner's ethstats table is absorbed into `/stats` (T10).
7. Migration ledger hygiene: duplicate prefixes (002×2, 003×2), missing 017. 024/025 are next free but the ledger is fragile.

## Swarm ground rules

- No two agents touch the same file in the same wave; conflict-heavy tasks (T2+T3, T6+T7) are grouped into one agent.
- Integrator gate between waves: `npm run build` + vitest + fresh-DB migration replay must be green before the next wave starts.
- Contracts frozen in Wave 0: WS `nodes`/`blocks` envelope types, component prop interfaces, T1 column list (incl. drift closure) — handed verbatim to downstream agents.
- Max useful concurrency ~4–6 agents (DAG gates + shared files), launched via a single AgentSwarm call per wave.
- Human-only gates: TLS termination + firewall for 3007, secret rotation, canary repoint, DNS, XDCStats retirement.

## Wave plan

### Wave 0 — Baseline & contracts (~0.5 h) · 1 explore agent + integrator
- Baseline: build, vitest, replay migrations 001→023 on scratch DB; document the schema-drift crash precisely.
- Freeze: WS envelope types, component prop interfaces, T1 column list.
- **Gate:** baseline green, contracts frozen.

### Wave 1 — Schema + docs (~1.5 h) · 2 agents parallel
- Agent A — **T1**: `dashboard/migrations/024_ethstats_stats_fields.{up,down}.sql` **+ drift closure** for the 8+ unmigrated `skynet.nodes` columns (all `IF NOT EXISTS`, no retypes); mirror `dashboard/lib/db/schema-skynet.sql`.
- Agent B — **T14** runbook skeleton + ADR for the `/stats` vs `/network` IA decision (docs only).
- **Gate:** 024 applies + reverses clean on fresh and live-copy DB.

### Wave 2 — Ingest (~2.5 h) · 1 agent (T2+T3 share files)
- **T2**: `mapBlock` keeps gasUsed/gasLimit/difficulty/txCount/timestamp; map `latestCommittedBlockInfo`; forward `uptime`/`mining`; UPSERT `stats_blocks` `ON CONFLICT DO NOTHING` (preserve `first_seen_at`).
- **T3**: persist `ws.remoteIp` (honor `x-forwarded-for`, strip `::ffff:`) into the IP column.
- **T16 part 1**: extend `dashboard/__tests__/lib/ethstats-ingest.test.ts` for new mappings.
- **Gate:** synthetic envelope round-trips all fields; existing ~40 tests green.

### Wave 3 — Geo + views (~2 h) · 2 agents parallel
- Agent A — **T4**: new `dashboard/lib/geo-enrich.ts`; batched/cached/rate-limited; never blocks ingest; private IPs skipped.
- Agent B — **T5**: `dashboard/migrations/025_stats_views.{up,down}.sql` — `v_stats_nodes`, `v_stats_network`, `v_stats_charts`; `EXPLAIN` uses `(node_id, collected_at)` + `(chain_id, number)`.
- **Gate:** views return on seeded data; ≥90% of public-IP nodes geolocated in one cycle.

### Wave 4 — Realtime fan-out (~2.5 h) · 1 agent (T6+T7 = one contract)
- **T6**: `nodes`/`blocks` channels in `ws-server.ts` (`BroadcastMessage` L187, `broadcastUpdates` L232, default subs L458); query T5 views; 10 s broadcast.
- **T7**: `useWebSocket.ts` — add `nodes`/`blocks` + fix missing `auth_required`/`auth_success` in the union.
- **Gate:** `wscat` subscribed to `['nodes','blocks']` receives both per cycle with frozen schema; existing channels regression-free.

### Wave 5a — UI components (~3.5 h) · 3 agents parallel (disjoint files, frozen prop interfaces)
- Agent A — **T9**: `components/stats/NetworkSelector.tsx` — controlled, options derived from live `chain_id`, no allowlist, `?net=` two-way bound.
- Agent B — **T10**: `components/stats/StatsNodeTable.tsx` — fork node-scanner table; add IP/Propagation/Uptime/Last-Committed columns; `behind = bestBlock(net) − blockNumber`.
- Agent C — **T11**: charts (LineChart/Sparkline + propagation histogram from `blocks.charts[net]`) + echarts map via `PeerMapChart`, theme-aware, null-geo omitted.

### Wave 5b — Assembly (~2 h) · 1 agent
- **T8**: `app/stats/page.tsx` in `DashboardLayout`, composes 5a output, `aria-live` timestamp, empty state.
- **T12**: Sidebar (Monitor group) + NavigationDock entries.
- **T13**: design-token conformance (type scale 12/13/14/24, radii 8/16/pill, light+dark).
- **Gate:** live render, zero console errors, `?net=51` deep-link preselects.

### Wave 6 — Validation gate (~2.5 h) · 2 agents parallel
- Agent A — **T15** `dashboard/scripts/stats-parity.ts` + **T16** remaining tests (view tests on seeded DB, channel-schema snapshot); CI green.
- Agent B — finalize **T14** runbook (`--ethstats <name>:<secret>@<host>:3007`, TLS/proxy note, PM2 procs `skynet-ethstats`/`skynet-ws`, dual-run window).
- **Gate:** acceptance criteria 1–10 (issue) except live cutover items.

### Wave 7 — Human gates (no agents)
TLS termination on 443 + firewall 3007 → rotate `ETHSTATS_WS_SECRET` → canary repoint 2–3 nodes (1 wk soak) → parity sign-off (T15) → full fleet repoint → 2 wk grace (XDCStats read-only) → retire (DNS, archive+tag repo, delete scraper).

## Time estimate

| Wave | Elapsed |
|---|---|
| 0 Baseline + contracts | ~0.5 h |
| 1 Schema + docs | ~1.5 h |
| 2 Ingest | ~2.5 h |
| 3 Geo + views | ~2 h |
| 4 Fan-out | ~2.5 h |
| 5a UI components | ~3.5 h |
| 5b Assembly + polish | ~2 h |
| 6 Validation | ~2.5 h |
| Integrator review/buffer (~30%) | ~5 h |
| **Total build (T1–T16)** | **~2.5–3 working days** |

Sequential solo estimate: ~8–10 days. Calendar time to XDCStats retirement: **~5 weeks** — canary soak (1 wk) and grace window (2 wk) are wall-clock gates the swarm cannot compress.

## Risks

- Subagent 30-min timeouts on T2/T5/T6 — mitigate by resuming the same agent.
- Schema-drift scope creep in T1 if live DB diverges further from the ledger than the review found.
- UI wave quality variance — mitigated by frozen prop interfaces + T13 conformance pass.
