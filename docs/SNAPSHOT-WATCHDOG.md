# Snapshot Freshness Watchdog (Issue #728)

SkyNet monitors the freshness of the official XDC snapshot downloads so
operators know before a stale or corrupt snapshot turns a new-node bootstrap
into a multi-day catch-up sync.

## Monitored endpoints

| Endpoint | Default URL | Env override |
|----------|-------------|--------------|
| mainnet  | `https://download.xinfin.network/xdcchain.tar` | `SNAPSHOT_MAINNET_URL` |
| apothem  | `https://download.xinfin.network/apothem.tar`    | `SNAPSHOT_APOTHEM_URL` |

## How it works

The `SnapshotWatchdog` background job (`lib/snapshot-watchdog.ts`, wired in
`services/background-jobs.ts`) sends an HTTP `HEAD` request to each endpoint
every 30 minutes (`SNAPSHOT_WATCHDOG_INTERVAL_MS`) and records
`Last-Modified` age and `Content-Length` in `skynet.snapshot_watchdog`
(migration 138). Disable it with `ENABLE_SNAPSHOT_WATCHDOG=false`.

## Alert rules

Alerts are deduplicated by fingerprint (`snapshot-<kind>-<endpoint>`) and
auto-resolve on recovery:

| Condition | Severity | Threshold |
|-----------|----------|-----------|
| Snapshot age past warn threshold | warning | `SNAPSHOT_STALE_WARN_SECONDS` (default 36 h) |
| Snapshot age past critical threshold | critical | `SNAPSHOT_STALE_CRITICAL_SECONDS` (default 72 h) |
| Size shrinks versus previous observation | warning | beyond `SNAPSHOT_SHRINK_TOLERANCE_PERCENT` (default 1%) |
| Endpoint does not answer HEAD | warning | any non-2xx / network error |

## Dashboard

The **Snapshot Freshness** panel on the Network page
(`components/SnapshotFreshnessPanel.tsx`) polls `GET /api/v1/snapshots`
every 60 s and shows per-endpoint snapshot age, download size, and status.
