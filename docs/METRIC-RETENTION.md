# Metric Retention Lifecycle — Issue #681

Downsampling rollups plus an S3 cold tier for `skynet.node_metrics`, so
multi-year trend queries keep working after raw samples age out.

## Tiers

| Tier | Storage | Contents | Window (default) |
|------|---------|----------|------------------|
| hot  | `skynet.node_metrics` | raw 1-minute samples | last 90 days (`METRICS_RAW_HOT_RETENTION_DAYS`; deletion owned by migration 018's `cleanup_old_metrics`) |
| warm | `skynet.node_metrics_hourly` (migration 198) | 1-hour rollups (avg/min/max per node) | raw older than 24 h (`METRICS_ROLLUP_AFTER_HOURS`) is rolled up; rollups kept 90 days (`METRICS_ROLLUP_HOT_RETENTION_DAYS`) |
| cold | S3-compatible object storage | one NDJSON object per UTC day of rollups, tracked in `skynet.cold_tier_exports` | everything past the warm window |

Lifecycle order is always **raw → rolled up → exported → deleted**. Nothing
is deleted before the next tier provably holds it:

- `scripts/data-retention.sh` deletes raw `node_metrics` only when the
  sample's hour bucket exists in `node_metrics_hourly`, and deletes warm
  rollups only when covered by a `cold_tier_exports` manifest entry
  (`RETENTION_REQUIRE_ROLLUP=true`, default; set to `false` for the old
  delete-only behavior).
- The cold export pass per UTC day is **PUT object → manifest row → warm
  delete**, so a failure never strands data and reruns are idempotent
  (deterministic object keys + `UNIQUE(object_key)`).

## Rollup policy

`skynet.rollup_node_metrics_1h(p_older_than)` (migration 198) aggregates
complete hour buckets of raw samples older than `p_older_than` into
`node_metrics_hourly`. It is incremental (only buckets with new raw samples
are recomputed) and idempotent (`ON CONFLICT (node_id, bucket) DO UPDATE`).

The policy runs hourly via the `MetricRetentionLifecycle` background job
(`METRICS_RETENTION_SWEEP_INTERVAL_MS`, default 1 h;
`ENABLE_METRIC_RETENTION=false` disables it) and on demand:

```bash
curl -X POST https://<skynet-host>/api/cron/metric-retention \
  -H "Authorization: Bearer $CRON_SECRET"
```

## Cold tier (S3-compatible)

Set these to enable (all three required):

```
METRICS_COLD_TIER_BUCKET=skynet-metrics-cold
METRICS_COLD_TIER_ACCESS_KEY_ID=...
METRICS_COLD_TIER_SECRET_ACCESS_KEY=...
```

Optional: `METRICS_COLD_TIER_REGION` (default `us-east-1`),
`METRICS_COLD_TIER_ENDPOINT` (S3-compatible stores such as MinIO; path-style
addressing), `METRICS_COLD_TIER_PREFIX` (default `metrics-cold/`),
`METRICS_COLD_DELETE_AFTER_EXPORT` (default `true`),
`METRICS_COLD_EXPORT_MAX_DAYS_PER_RUN` (default `7`).

Objects are laid out as
`<prefix>node_metrics_hourly/yyyy/mm/dd/node_metrics_hourly_<yyyy-mm-dd>.ndjson`
— newline-delimited JSON, one rollup row per line, signed with AWS SigV4 (the
same dependency-free signer as the replication sinks, #697). The
`skynet.cold_tier_exports` manifest records each object's key, time range,
row count, byte size and SHA-256.

## Read path

`GET /api/v1/nodes/[id]/metrics/history?hours=...` transparently spans the
tiers: recent data comes from raw samples (bucketed by `interval` as
before), older data from the warm rollups, and data past the warm window
from the cold tier via the manifest. The response includes a `tiers` array
naming the tiers that served the query; warm/cold segments are always hourly
resolution. Tier failures degrade gracefully — a missing rollup table or an
unreadable S3 object never fails the request.

`GET /api/v1/metrics/retention` reports the effective configuration (secrets
masked), warm-tier coverage and cold-tier export totals.

## TimescaleDB coordination

This complements `docs/TIMESCALEDB.md` rather than duplicating it: migration
021's hypertable/compression on raw `node_metrics` still applies when
TimescaleDB is installed, and no second raw-data retention policy is
introduced (#456 lesson). The rollup and manifest tables are plain
PostgreSQL so the lifecycle works with or without the extension; deployments
on TimescaleDB may later swap the rollup function for a continuous aggregate
without changing the warm/cold read path.
