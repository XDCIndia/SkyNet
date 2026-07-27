# API Per-Key Usage Metering — Issue #670

Meters public-API usage per developer key with a developer dashboard and
official TypeScript/Python SDKs.

## Attribution

Every metered call is attributed to a **key label** — an API-key id or
developer slug matching `^[a-zA-Z0-9_.:@-]{1,128}$`. Reporters must never
send the raw API key as the label: the metering store
(`skynet.api_usage_events`, migration 202) holds no secrets.

Events carry the endpoint path, HTTP method, response status, ok flag and
latency. Rows persist to `skynet.api_usage_events`.

## Ingest

```
POST /api/v1/developer/usage        (API key required)
{ "events": [
  { "keyLabel": "integrator-a", "endpoint": "/api/v1/nodes", "method": "GET",
    "statusCode": 200, "latencyMs": 120, "ts": "..." }
] }
```

- Max 500 events per batch; invalid events are rejected individually and
  counted in the `rejected` field.
- `ok` defaults to `statusCode < 400` when omitted; `ts` defaults to now.

The official SDKs meter themselves: pass `keyLabel` (TS) / `key_label`
(Python) to the client and calls are buffered and flushed to this endpoint
automatically (see `sdk/typescript`, `sdk/python`).

## Aggregates + monthly quota

```
GET /api/v1/developer/usage?window=24h&key=integrator-a
```

Returns per-key usage (requests, usage share, error rate, avg/p50/p95
latency, top endpoints), a per-endpoint breakdown, and the trailing-30-day
quota evaluation:

- `API_USAGE_MONTHLY_QUOTA` (default 1000000) — requests allowed per key
  per rolling 30 days.
- `API_USAGE_QUOTA_WARNING_RATIO` (default 0.8),
  `API_USAGE_QUOTA_CRITICAL_RATIO` (default 1.0) — severity thresholds on
  `usage / quota`.

After every ingest the trailing-30-day per-key counts are evaluated; while
any key is at or above the warning ratio a deduped alert lives in
`skynet.alerts` (fingerprint `api-usage-quota`), auto-resolved when every
key drops back under the warning ratio.

## Developer dashboard

`/developers` renders the metering data: quota status banner, per-key
usage table (requests, share, error rate, p50/p95 latency, top endpoints)
and the per-endpoint breakdown, switchable across 1h/24h/7d/30d windows.

## Official SDKs

- TypeScript — `sdk/typescript` (`@skynet/sdk`): zero-dependency
  fetch-based `SkyNetClient` with opt-in self-metering.
- Python — `sdk/python` (`skynet-sdk`): zero-dependency urllib-based
  `SkyNetClient` with opt-in self-metering.

Both send the API key as `Authorization: Bearer <key>`, unwrap the
`{ success, data }` envelope, and raise a typed error carrying the HTTP
status and API error code.
