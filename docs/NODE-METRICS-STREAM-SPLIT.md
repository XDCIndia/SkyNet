# `skynet.node_metrics` is two streams in one table — design + phase 1 (#886)

Status: design + non-destructive phase 1 implemented. Physical split NOT
executed — that is explicitly out of scope for this PR (see "Prohibitions"
in #886). This document also carries the proposed migration for the
maintainer's review; it is **not** in `migrations/` and has **not** been
applied to production.

## 1. The finding (verified against production, 2026-07-30)

`skynet.node_metrics` is written by two structurally different producers
that share one schema:

| | chain event | host telemetry |
|---|---|---|
| writer | `lib/ethstats-ingest.ts` (`upsertEthstatsNode`) | `lib/collector.ts`, `app/api/v1/nodes/heartbeat`, `app/api/v1/nodes/[id]/heartbeat`, `app/api/v1/nodes/metrics` |
| trigger | one row per ethstats block/stats event | poll/push cycle (~30s nominal) |
| volume (1h, verified) | 197,661 rows | 461 rows |
| distinct node_ids (1h) | 61 | 2 |
| distinct node_ids (all-time, 87h) | 422 | 6 |
| disk/cpu/memory columns | **always NULL** — the ethstats wire protocol has no such fields | populated (when the agent successfully reads them) |
| block_hash / block_height | always set | also set (both streams report the node's head) |

Verified overlap: **zero** — no `node_id` has ever written both streams
(checked against the full 87h of retained history, not just the last hour).
That is an accident of which nodes happen to be registered ethstats peers
vs. agent-managed nodes; nothing in the schema or the writers enforces it.
`lib/ingest/persist.ts` (#634, OTLP/Prometheus remote-write ingestion) binds
an arbitrary API-keyed `node_id` to a third write path with yet another
column subset (`block_height`, `sync_percent`, `peer_count`,
`tx_pool_pending/queued`, `is_syncing` — no host-resource columns), and nothing
stops a node that is also an ethstats peer from acquiring an API key and
starting to push through that path too. Checked: none of the 3 currently
issued API keys belong to a chain-event node_id today, but that is current
topology, not a guarantee.

Table stats at time of writing: 12,392,614 rows, 6302 MB, oldest row 87h old,
newest row current — consistent with the ~4.7M rows/day growth cited in #886
and #881.

## 2. Writer census

| Writer | Stream | Columns written |
|---|---|---|
| `lib/ethstats-ingest.ts:756` (`upsertEthstatsNode`) | chain event | `node_id, block_height, block_hash, peer_count, is_syncing, client_type, client_version, rpc_latency_ms, tx_pool_pending, gas_price, gas_used, gas_limit, difficulty, tx_count, block_time, collected_at` |
| `lib/collector.ts` (`collectAndStoreMetrics`/`insertMetrics`) | host telemetry | dynamic column list built from `Partial<NodeMetric>`; includes `cpu_percent`/`memory_percent`/`disk_percent` when the RPC/Prometheus scrape succeeds (verified: `lib/collector.ts:235-240`) |
| `app/api/v1/nodes/heartbeat/route.ts` (public heartbeat) | host telemetry | `node_id, block_height, sync_percent, peer_count, cpu_percent, memory_percent, disk_percent, disk_used_gb, disk_total_gb, tx_pool_pending, tx_pool_queued, gas_price, rpc_latency_ms, collected_at` |
| `app/api/v1/nodes/[id]/heartbeat/route.ts` (Go agent heartbeat) | host telemetry | the fullest writer: adds `block_hash, client_type, client_version, storage_type, os_type, os_release, os_arch, kernel_version, ipv4, security_score, security_issues, disk_read_bps, disk_write_bps, disk_iops, net_rx_bps, net_tx_bps` |
| `app/api/v1/nodes/metrics/route.ts` | host telemetry | `node_id, block_height, sync_percent, peer_count, cpu_percent, memory_percent, disk_percent, disk_used_gb, disk_total_gb, tx_pool_pending, tx_pool_queued, gas_price, rpc_latency_ms, collected_at` |
| `lib/ingest/persist.ts` (`insertNodeMetrics`, #634 OTLP/Prometheus) | third path, host-shaped but thin | `node_id, block_height, sync_percent, peer_count, tx_pool_pending, tx_pool_queued, is_syncing, collected_at` — **no** cpu/memory/disk. Grouped with "host telemetry" by identity (self-reporting via an API key bound to one node) but does not currently supply the columns that discriminate the other two host writers from ethstats. Low volume, newer feature. |

Note: `consensus_epoch`, `qc_valid`, `vote_participation_percent`,
`block_producer` and several other columns are NULL in effectively every row
regardless of stream — no writer in the repo computes them (tracked
separately in #835/#850, not part of this issue).

## 3. Reader census — which stream each one actually wants

Read paths fall into three groups. Group C is the one this PR fixes.

### A. Correctly want "any stream" (chain-progress data — block height,
block hash, peer count, is_syncing, client version — real and meaningful on
both streams; restricting to one would drop legitimate data)

`lib/equivocation-detector.ts`, `lib/signing-grid.ts`,
`app/api/v1/consensus/gap-blocks/route.ts`,
`app/api/v1/consensus/signing-grid/route.ts`,
`app/api/v1/consensus/qc-stats/route.ts` (fallback),
`app/api/v1/consensus/epoch-status/route.ts`,
`app/api/v1/network/block-comparison/route.ts`,
`app/api/v1/network/fork-status/route.ts`,
`app/api/v1/network/divergence/route.ts`,
`services/background-jobs.ts` (`checkBlockHashDivergence`, stall/disk checks
— already correctly filtered per-metric, see below),
`services/consensus-war-room.ts`,
`app/api/v1/network/upgrades/route.ts`,
`app/api/v1/security/posture/route.ts`, `lib/client-cve-monitor.ts`,
`app/api/v2/network/height/route.ts`, `app/api/v2/network/health/route.ts`,
`app/api/export/social-card/route.ts`, `app/api/metrics/route.ts`,
`lib/explorer-watchdog.ts`, `lib/rollout-gate.ts` +
`app/api/v1/upgrades/plans/[id]/gate/route.ts`,
`app/api/v1/nodes/[id]/timeline/route.ts`,
`app/api/v1/nodes/[id]/stall-risk/route.ts` + `lib/stall-predictor.ts`,
`app/api/v1/masternodes/*`, `services/runbook-engine.ts`,
`lib/alert-engine.ts` (stall/divergence checks),
`lib/health.ts` / `lib/self-monitor.ts` (ingestor-liveness `MAX(collected_at)`
— deliberately stream-agnostic: "has anything landed at all" is a fair
question of either stream, correct as-is),
`app/api/v1/nodes/[id]/heartbeat/route.ts`'s own internal reth-FCU-status and
divergence-detection queries (`block_hash`/`block_height`, either stream is
fine).

These are unaffected by this PR — filtering them to one stream would be a
regression, not a fix (e.g. gap-blocks and signing-grid need block data from
all ~400 ethstats-reporting nodes, not just the 6 agent-managed ones).

### B. Correctly already scoped to host telemetry (filter on the very
host-only column they need, which incidentally isolates the right stream)

`app/api/v1/nodes/[id]/disk-full-eta/route.ts` (`disk_percent IS NOT NULL`),
`app/api/v1/nodes/[id]/database/route.ts` (`db_total_size IS NOT NULL`),
`services/background-jobs.ts`'s disk-full check (`disk_percent IS NOT NULL`),
`app/api/v1/analytics/route.ts`'s cpu/memory/disk chart buckets (`cpu_percent
IS NOT NULL` etc.), `lib/sla.ts`'s per-node SLA queries (isolated by
`node_id`, not by column — correct because a node currently writes only one
stream, see the caveat in §1).

No changes needed here; listed to show they were checked, not skipped.

### C. Were silently mixing both streams — the correctness bug hiding
inside the performance issue — **fixed in this PR**

1. **`lib/sla.ts`** `sampleCounts()` — a fleet-wide SLA (`node_id IS NULL`,
   a documented, supported configuration — "node_id NULL means fleet-wide")
   counted `COUNT(*)`/`FILTER` across **all** rows in the window with no
   stream distinction. Concretely, before this fix: a fleet-wide
   `availability` SLA would read ~100% attainment even if every
   agent-managed host were completely down, because ethstats keeps writing
   ~198k rows/hour regardless of agent health. A fleet-wide `sync_percent` /
   `peer_count` / `rpc_latency_ms` SLA's attainment was ~99.98% determined by
   ethstats' per-block values, statistically drowning out any signal from
   the actual monitored hosts (461 rows/hour vs. 197,661). No fleet-wide SLA
   is configured in production today (`sla_definitions` has zero rows with
   `node_id IS NULL`), so this was latent, not actively wrong — but it is
   the sharpest, most literal instance of "hiding a correctness bug inside a
   performance issue" in the whole codebase: the bug would have been
   invisible in any test that didn't know to ask about it.
2. **`services/scoring-engine.ts`** `LATEST_METRICS_JOIN` — took the latest
   `node_metrics` row per node for cpu/memory/disk. A chain-event row (all
   three NULL) landing after a real host-telemetry row would silently mask
   it, falling through to a possibly-stale `nodes.*` denormalized fallback.
3. **`app/api/v1/fleet/status/route.ts`** — the main fleet dashboard's
   per-node `status` classification (`degraded` on `cpu_percent > 90 OR
   disk_percent > 90`) read both from one merged "latest row" CTE.
4. **`app/api/v1/fleet/overview/route.ts`** — identical pattern and bug.
5. **`app/api/fleet/route.ts`** (legacy `/api/fleet`) — identical pattern.
6. **`app/api/v1/nodes/route.ts`** — the main paginated nodes list; cpu/
   memory/disk/OS fields came from one `SELECT * ... LATERAL` "latest row."
7. **`app/api/v2/costs/route.ts`** — cost-estimation dashboard;
   `disk_used_gb`/`disk_total_gb` (the entire basis for the storage-cost
   estimate) came from the unfiltered latest row per node.
8. **`app/api/v2/nodes/benchmark/route.ts`** — per-node benchmark score;
   cpu/memory/disk sub-scores came from the unfiltered latest row.
9. **`app/api/diagnostics/route.ts`** — admin `disk_usage`/`memory_profile`
   diagnostic actions.

**Important honesty note**: for every one of these, the *current* production
data does not actually exhibit corrupted output, because the two streams'
`node_id` sets are disjoint today (§1). The bug is real and load-bearing in
the code (nothing detects or prevents dual-reporting), but it is currently
**latent**, not actively producing wrong numbers. The fix is still worth
doing now: it is cheap, it is the direct mechanical answer to "make read
paths filter to the stream they want," and it removes a landmine that #634
(OTLP ingestion, which explicitly supports binding a new push path to an
existing node_id) makes newly possible to step on.

### D. Same latent risk, identified but **not** touched in this PR

`lib/alert-investigator.ts`'s per-incident metric snapshot (disk/cpu/memory,
no stream filter) and a few smaller, less-trafficked node-scoped lookups
follow the identical pattern and would benefit from the same one-line
`HOST_TELEMETRY_SQL` predicate. Left out to keep this diff reviewable;
flagged here as a fast-follow using the shared helper in
`lib/node-metrics-stream.ts`.

### E. A pre-existing, unrelated bug noticed during this census (not fixed
here — out of scope for #886)

`app/api/v1/economics/route.ts`, `app/api/v1/gas/price/route.ts`,
`app/api/v1/gas/oracle/route.ts`, and `app/api/cron/network-economics/route.ts`
all query `(metrics->>'gasPrice')::numeric` against `skynet.node_metrics`.
**`node_metrics` has no `metrics` jsonb column** — verified directly against
production: `ERROR: column "metrics" does not exist`. These queries have
never worked; they are wrapped in try/catch and silently fall back to
defaults, so the bug has never surfaced as a 500. The real gas price is
sitting right there in the `gas_price` bigint column (populated by both the
ethstats and host-telemetry writers). Recommend filing separately — it's a
one-line fix but unrelated to the stream split.

## 4. Target shape — options and tradeoffs

**Constraints that shape this decision**: 12.3M rows today, ~4.7M/day
growth; the metric-retention rollup lags "now" by up to
`METRICS_ROLLUP_AFTER_HOURS` (default 24h); the migration runner
(`lib/db/migrate.ts`) wraps every `.up.sql` in a single `BEGIN`/`COMMIT` and
aborts the whole run on error (confirmed by reading the runner — this rules
out `CREATE INDEX CONCURRENTLY` through the normal path, see §6); and this
is 100% live production data feeding `/stats`, the war room, fleet status,
SLA and forecasting — no acceptable downtime budget for a rewrite.

**Option A — discriminator column (or derived predicate) + partial indexes,
single table.**
Add a way to tell the streams apart — either inferred from existing columns
(what this PR implements, zero migration) or a literal `source` column
populated by each writer going forward (small, additive migration, no
backfill required since historical NULL falls back to the derived
predicate) — plus partial indexes built on that predicate.
*Pros*: additive-only, no row ever moves, `ADD COLUMN ... NULL` and
`CREATE INDEX ... WHERE ...` are both fast on this table (measured below),
fully reversible, works incrementally (readers migrate one at a time),
composable with a later physical split (the column becomes the partition/
copy key when that day comes).
*Cons*: does not reduce total row count or storage (the 4.7M/day growth
continues), does not give the chain-event and host-telemetry streams
independently evolvable schemas (adding a chain-event-only column still
alters the same 12.3M-row table), does not change the 90-day-raw retention
default that's arguably wrong for a per-block stream (#886 item 3 — separate
follow-up).

**Option B — two physical tables (e.g. `chain_events` / `host_metrics`) with
a compatibility view for legacy readers.**
*Pros*: the "correct" long-term shape — each stream gets its own schema,
its own retention policy (a per-block stream genuinely does not need 90 days
raw; host telemetry might), its own indexes without bloating the other's,
and the growth-rate conversation becomes trivial (drop/rearchive
`chain_events` aggressively without touching `host_metrics`).
*Cons*: requires copying/backfilling 12.3M+ (and growing ~4.7M/day) rows
out of a live table — real outage risk if done as one blocking operation,
and the standard migration runner's single-transaction-abort-on-error model
is a poor fit for a multi-hour backfill. Every reader in §3 groups A/B/C
must be repointed (directly or via the compat view) before the old table can
be retired — this is the "multi-step operation with real outage risk" #886
explicitly rules out of scope for this PR. Not recommended to attempt inside
one migration; if pursued, it should be its own dedicated project with a
maintenance window, done via logical replication or a batched background
copy, not a single migration file.

**Option C — declarative partitioning by stream.**
Architecturally similar to B's benefits (partition pruning gets you most of
B's query wins without a compatibility view, since the parent table name
doesn't change), but converting an *existing, non-partitioned* 12.3M-row
table into a partitioned one is not a simple `ALTER TABLE` — Postgres
requires creating a new partitioned parent and moving data into it, which is
the same backfill operation as Option B with an extra layer of DDL
complexity (partition key must be part of any unique constraint, etc.). It
does not avoid B's risk; it's a special case of it. Not recommended as a
near-term step for the same reason.

### Recommendation: Option A now; Option B/C explicitly deferred

Ship Option A in two steps:

1. **Already implemented (this PR, zero DDL)**: a derived predicate —
   `disk_percent IS NOT NULL OR cpu_percent IS NOT NULL OR memory_percent IS
   NOT NULL` — computed from existing columns, centralized in
   `lib/node-metrics-stream.ts`, and applied to every read path in §3-C.
   This is the actual correctness win and required no migration at all.
2. **Proposed migration, for review, not applied** (§6): two partial
   indexes built on that same predicate, so the filter added in step 1 is
   cheap instead of a sequential scan. No new column, no backfill, nothing
   moved.

A literal `source` column (populated by each writer going forward) is a
reasonable **phase 2** once step 2 has been live for a while and the
maintainer wants writer-declared truth instead of an inferred predicate —
sketched in §7, not requested for this PR.

Physical split (Option B) is explicitly **not** proposed as a next step to
execute; it is real, valuable future work but needs its own project with a
maintenance window and a non-single-transaction migration strategy, per
#886's own scope note.

## 5. What was implemented in this PR (non-destructive, zero DDL)

- `lib/node-metrics-stream.ts` (new): `HOST_TELEMETRY_SQL` / `CHAIN_EVENT_SQL`
  — the derived discriminator, as inlineable SQL text (no bind params, safe
  to concatenate into any query), plus `isHostTelemetryRow()` for the rare
  case where a row is already fetched via `SELECT *`.
- Applied to the 9 read paths in §3-C. Every one of them now asks for the
  stream it actually wants instead of "whatever the latest row happens to
  be." No row was moved, no column was added, no table was locked.
- **Not touched**: every reader in §3-A/B (would be a regression) and the
  fast-follow list in §3-D (kept out of this diff for reviewability).

## 6. Proposed migration (for review — NOT applied, NOT added to
`migrations/`)

Two partial indexes on the existing derived predicate. No new column, no
backfill, no row moved. Full files below; also written to
`docs/886-migration/node_metrics_stream_split.up.sql` and `.down.sql` in
this branch for direct reuse (delete the maintainer-assigned-id placeholder
and drop it into `migrations/NNN_....up/down.sql` once an id is assigned —
per #886, that numbering is the maintainer's call, not this PR's).

```sql
-- .up.sql
CREATE INDEX IF NOT EXISTS idx_node_metrics_host_telemetry
  ON skynet.node_metrics (node_id, collected_at DESC)
  WHERE disk_percent IS NOT NULL OR cpu_percent IS NOT NULL OR memory_percent IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_node_metrics_chain_event
  ON skynet.node_metrics (collected_at DESC)
  WHERE disk_percent IS NULL AND cpu_percent IS NULL AND memory_percent IS NULL;
```

```sql
-- .down.sql
DROP INDEX IF EXISTS skynet.idx_node_metrics_host_telemetry;
DROP INDEX IF EXISTS skynet.idx_node_metrics_chain_event;
```

**Operational note, confirmed by reading `lib/db/migrate.ts`**: the runner
wraps every migration's `.up.sql` in one `BEGIN ... COMMIT`.
`CREATE INDEX CONCURRENTLY` cannot run inside a transaction block at all
(Postgres rejects it outright), so the files above deliberately do **not**
use `CONCURRENTLY` — they are runner-compatible as written, at the cost of a
normal exclusive lock on `node_metrics` for the duration of each
`CREATE INDEX`. If a fully non-blocking build is preferred instead, run the
`CONCURRENTLY` variant by hand outside the runner (see the fuller comment in
the `.up.sql` file) and record the migration id in `schema_migrations`
manually so the runner doesn't try to re-run it later.

### Tested on a throwaway clone of production (created and dropped during
this work — not left behind)

Clone built via `pg_dump -Fc -t skynet.nodes -t skynet.node_metrics` from the
live `skynet` database (12,414,671 rows at dump time) restored into a
scratch database, `ANALYZE`d, then the migration applied and rolled back:

| Operation | Measured time |
|---|---|
| `CREATE INDEX idx_node_metrics_host_telemetry` | 1.52s |
| `CREATE INDEX idx_node_metrics_chain_event` | 6.98s |
| `.down.sql` (both `DROP INDEX`) | <0.2s total |
| (for comparison, phase-2 sketch) `ALTER TABLE ... ADD COLUMN source text` | 1.06s (metadata-only) |

No concurrent write load existed on the clone, so treat these as a floor,
not a ceiling, for production — apply in a low-traffic window regardless.

### EXPLAIN (ANALYZE, BUFFERS) — before/after, both real

**Query under test**: the fleet-wide SLA "availability" bucket-occupancy
query (`lib/sla.ts`), scoped to the host-telemetry stream — exactly the
query described in finding C.1 above, over a 24h window. This is a real
function in the codebase (`sampleCounts()`), exercised here directly via
`psql` with the same SQL it would now generate for a fleet-wide SLA.

**Before — production (live, read-only), unfiltered (mixes both streams,
the pre-fix behavior)**:
```
Aggregate (actual time=2389.336..2389.336 rows=1 loops=1)
  Buffers: shared hit=822886 read=56283 written=2005
  -> HashAggregate (actual time=2389.192..2389.317 rows=289 loops=1)
     -> Index Only Scan using idx_metrics_collected_at (actual time=88.061..1903.583 rows=4609974 loops=1)
Execution Time: 2407.532 ms
```

**After — production (live, read-only), filtered to `HOST_TELEMETRY_SQL`,
no new index yet (this PR's actual code change, step 1)**:
```
Aggregate (actual time=628.457..640.308 rows=1 loops=1)
  Buffers: shared hit=4087477 read=253428 written=1172
  -> Gather Merge (actual time=627.909..640.212 rows=856 loops=1)
       Workers Launched: 2
       -> Parallel Index Scan using idx_metrics_collected_at (actual time=10.886..612.929 rows=3692 loops=3)
            Filter: (disk_percent IS NOT NULL) OR (cpu_percent IS NOT NULL) OR (memory_percent IS NOT NULL)
            Rows Removed by Filter: 1533012
Execution Time: 656.619 ms
```
3.7x faster wall-clock (parallelism kicks in once the planner sees a
selective filter), but note it touches *more* total buffers (4.3M vs. 823k)
— it's doing more I/O, just spread across two workers. This is the honest
in-between state: correct, and faster in wall-clock, but not yet cheap.

**With the proposed partial index** (throwaway clone, same 12.4M-row data,
`ANALYZE`d, ran twice to warm cache before capturing plan so this isolates
the index's effect rather than cold-cache noise):
```
Aggregate (actual time=40.714..40.716 rows=1 loops=1)
  Buffers: shared read=3152
  -> HashAggregate (actual time=40.533..40.688 rows=288 loops=1)
       -> Bitmap Heap Scan on node_metrics (actual time=15.071..38.055 rows=11039 loops=1)
            -> Bitmap Index Scan on idx_node_metrics_host_telemetry (actual time=14.584..14.584 rows=11039 loops=1)
Execution Time: 65.120 ms
```
And, for a fair same-clone, same-cache-state comparison, the unfiltered
query on the identical clone data: **5080.615 ms** (buffers: hit=3,795,863
read=237,657). **Filtered + indexed: 65.120 ms, buffers: read=3,152** — a
~78x wall-clock improvement and roughly 1,200x fewer buffer touches, on
identical data.

Headline result: adding the code-only filter (step 1, already shipped in
this PR) makes this query correct and 3.7x faster; adding the partial index
(step 2, proposed migration, not yet applied) makes it correct and ~78x
faster. Both numbers are real, taken minutes apart, on the table shapes
described above.

## 7. Sketch: phase-2 `source` column (not requested in this PR)

If the maintainer wants writer-declared truth instead of an inferred
predicate (e.g. because a future writer's column shape doesn't cleanly
map to "has any host-resource column"), the natural next step is:

```sql
ALTER TABLE skynet.node_metrics ADD COLUMN IF NOT EXISTS source text;
```
(measured 1.06s on the same clone — metadata-only, no rewrite, no backfill
required: historical NULL rows keep working via
`COALESCE(source, <derived predicate>)` in read paths, so this can ship
without a blocking UPDATE across 12.3M rows). Each of the writers in §2
would add one literal value to its INSERT — `'ethstats'`, `'agent'`,
`'collector'`, `'otlp'` — trivial one-line changes, no behavior change to
existing rows. This is a superset stepping stone toward Option B (§4): once
every writer is disciplined about `source`, a later physical split becomes
a mechanical copy keyed on that column, done at leisure, rather than a
rushed single-migration operation. Not implemented here — flagged for the
maintainer's prioritization, not assumed.
