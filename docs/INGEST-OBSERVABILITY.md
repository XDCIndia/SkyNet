# Ingest Observability — Latency Tracing + Metric-Ingest Audit (Issue #685)

SkyNet dogfoods observability on its own ingestion pipeline. This feature
answers "why is this metric late/missing?" with data instead of manual DB
spelunking, and detects when the pipeline itself silently degrades.

## Components

### 1. Ingest-path latency tracing

Every ethstats message handled by `ethstats-server.ts` is traced end to end:

```
receive → parse → validate → db_persist → ws_broadcast
```

- `dashboard/lib/ingest-tracing.ts` — dependency-free, OTel-shaped trace
  model (trace id, per-stage spans with offsets/durations). The repo carries
  no OpenTelemetry dependency (`lib/tracing.ts.example` is opt-in), so the
  hot path stays free of new deps.
- Completed traces live in a bounded in-process ring buffer (500 entries).
- **Persisted traces** land in `skynet.ingest_traces` (migration 187):
  error traces and slow traces always, ordinary traces sampled.

Knobs (ethstats-server process):

| Env var | Default | Meaning |
| --- | --- | --- |
| `INGEST_TRACE_SAMPLE_RATE` | `0.02` | Fraction of ordinary traces persisted |
| `INGEST_TRACE_SLOW_MS` | `250` | Duration at/above which a trace is always persisted |

The `ws_broadcast` span is timed inside `upsertEthstatsNode` (the
`pg_notify('stats_block' | 'stats_node_update')` calls the ws-server LISTENs
on) via the `spanHook` option, so the waterfall shows the true
receive→broadcast latency.

### 2. Metric-ingest data-quality audit

`dashboard/lib/ingest-audit.ts` runs four checks over the pipeline's own
output:

| Check | What it catches | Severity |
| --- | --- | --- |
| `silent_node` | Active node that previously reported went quiet past the window | warning (critical past 4× window) |
| `metric_gap` | Arrival gaps larger than cadence × multiplier in `node_metrics` | warning |
| `out_of_order` | Block height/time regressing as `collected_at` advances (clock skew, replays, dual reporters) | warning |
| `cardinality` | Distinct node names / client versions approaching their caps | info ≥50%, warning ≥80%, critical ≥100% |

Findings are appended to `skynet.ingest_audit_findings` (migration 187) and
fire deduped alerts (`rule_type = 'ingest_audit'`) that auto-resolve when the
condition clears.

The audit runs in-process as the `IngestAuditJob` background job every
`INGEST_AUDIT_INTERVAL_MS` (default 5 min, disable with
`ENABLE_INGEST_AUDIT=false`) or on demand:

```bash
curl -X POST https://<skynet-host>/api/cron/ingest-audit \
  -H "Authorization: Bearer $CRON_SECRET"
```

Knobs:

| Env var | Default | Meaning |
| --- | --- | --- |
| `INGEST_AUDIT_SILENT_WINDOW_MS` | `900000` | Silent-node window (15 min) |
| `INGEST_AUDIT_GAP_EXPECTED_MS` | `15000` | Expected metrics cadence |
| `INGEST_AUDIT_GAP_MULTIPLIER` | `12` | Gap flag threshold multiplier |
| `INGEST_AUDIT_OOO_MIN_COUNT` | `3` | Min out-of-order samples to flag |
| `INGEST_AUDIT_MAX_NODE_NAMES` | `5000` | Node-name cardinality cap |
| `INGEST_AUDIT_MAX_CLIENT_VERSIONS` | `500` | Client-version cardinality cap |

## API + UI

- `GET /api/v1/ingest/traces` — recent traces (filters: `node`, `event`,
  `minDurationMs`, `sinceMinutes`, `limit`) plus per-stage avg/p50/p95/p99/max
  latency summary.
- `GET /api/v1/ingest/audit` — findings over `hours` (default 24), active
  `ingest_audit` alert count, effective thresholds.
- `/network/ingest` (sidebar → Analyze → Ingest Pipeline) — trace waterfall
  viewer, stage latency table, and the findings feed.

Both API routes degrade to `available:false` when migration 187 has not been
applied instead of erroring.

## Migration

```bash
cd dashboard
npm run db:migrate   # applies 187_ingest_observability.up.sql
```

Rollback: `187_ingest_observability.down.sql` drops both tables.

## Tests

- `__tests__/lib/ingest-tracing.test.ts` — recorder, sampling, ring buffer,
  latency summaries, persistence.
- `__tests__/lib/ingest-audit.test.ts` — detectors + audit orchestration
  (alert dedupe/auto-resolve, graceful degradation).
- `__tests__/lib/ingest-observability-migration.test.ts` — static migration guard.
- `__tests__/api/v1/ingest-observability.test.ts` — API surface.
