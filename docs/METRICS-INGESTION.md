# Metrics Ingestion — OpenTelemetry & Prometheus (#634)

SkyNet accepts client-native metrics alongside the agent/heartbeat path. Node
operators who already run Besu's OTLP exporter, XDC/geth's
`/debug/metrics/prometheus`, or ethereum-metrics-exporter can point their
existing observability stack at SkyNet — no SkyNet agent required.

Two endpoints, both under `dashboard/app/api/v2/telemetry/`:

| Endpoint | Protocol |
|---|---|
| `POST /api/v2/telemetry/otlp/v1/metrics` | OTLP/HTTP + JSON (`ExportMetricsServiceRequest`) |
| `POST /api/v2/telemetry/prom/write` | Prometheus remote-write (snappy + protobuf `WriteRequest`) |

## Authentication & node binding

Both endpoints authenticate with the existing API keys
(`Authorization: Bearer <key>`, `skynet.api_keys` / `API_KEYS`) and require
the `metrics:write` scope (the legacy `metrics` permission is accepted as
equivalent; master keys with `*` always pass).

Every stream is bound to a registered node, so ingested data joins the
existing node pages and alerting unchanged:

- **Node-scoped key** — writes its own node (`api_keys.node_id`). An
  `x-node-id` header naming a *different* node is rejected.
- **Master key** — must send `x-node-id: <uuid-or-unambiguous-name>`; names
  that exist on more than one chain are refused (same #544 ambiguity guard
  as the heartbeat path).

## Curated XDC metric schema

Cardinality control is non-negotiable: **only the metrics below are stored**.
Everything else is dropped with a bounded sample of names logged per batch —
unknown metrics are never stored raw.

| Client-native metric name | Aliases | `skynet.node_metrics` column |
|---|---|---|
| `chain_head_block` | `blockchain_chain_head_block` | `block_height` |
| `chain_head_header` | — | *(virtual)* network height → derives `sync_percent`, `is_syncing` |
| `p2p_peers` | — | `peer_count` |
| `txpool_pending` | `txpool_pending_transactions` | `tx_pool_pending` |
| `txpool_queued` | `txpool_queued_transactions` | `tx_pool_queued` |

Derived fields: when both `chain_head_block` and `chain_head_header` are
present in a batch, `sync_percent = min(100, block/header × 100)` and
`is_syncing = block < header`.

Each accepted batch appends one row to `skynet.node_metrics` with the mapped
columns, `collected_at` taken from the latest sample timestamp (or receive
time when samples carry none).

## Limits

| Limit | Env var | Default | Behaviour when exceeded |
|---|---|---|---|
| Samples per batch | `METRICS_INGEST_MAX_SAMPLES_PER_BATCH` | 5000 | `413 BATCH_TOO_LARGE` |
| Requests/sec per API key | `INGEST_MAX_SAMPLES_PER_SEC` | 10 (burst 2×) | `429 QUOTA_EXCEEDED` |
| Active streams per key | `INGEST_MAX_ACTIVE_SERIES` | 50 per 300s window | `429 QUOTA_EXCEEDED` |

Quotas are bucketed by a SHA-256 fingerprint of the API key (#732
ingestion-guard) — one key's runaway exporter never affects other keys.

## Sample: OpenTelemetry collector (XDC mainnet)

Scrapes the node's Prometheus endpoint and forwards as OTLP/HTTP+JSON:

```yaml
receivers:
  prometheus:
    config:
      scrape_configs:
        - job_name: xdc-node
          scrape_interval: 15s
          static_configs:
            - targets: ['localhost:6060']  # /debug/metrics/prometheus

exporters:
  otlphttp:
    endpoint: https://skynet.example.com
    metrics_endpoint: https://skynet.example.com/api/v2/telemetry/otlp/v1/metrics
    encoding: json
    headers:
      authorization: Bearer ${SKYNET_API_KEY}
      x-node-id: ${SKYNET_NODE_ID}   # master keys only

service:
  pipelines:
    metrics:
      receivers: [prometheus]
      exporters: [otlphttp]
```

Besu's native OTLP exporter can target the same endpoint directly
(`--metrics-telemetry-enabled` equivalent config), as can
ethereum-metrics-exporter fronted by a collector.

## Sample: Prometheus `remote_write` (XDC testnet)

```yaml
scrape_configs:
  - job_name: xdc-node
    static_configs:
      - targets: ['localhost:6060']

remote_write:
  - url: https://skynet.example.com/api/v2/telemetry/prom/write
    authorization:
      credentials: ${SKYNET_API_KEY}
    headers:
      x-node-id: ${SKYNET_NODE_ID}   # master keys only
    write_relabel_configs:
      # optional client-side cardinality trim — SkyNet drops unmapped
      # metrics server-side regardless
      - source_labels: [__name__]
        regex: 'chain_head_block|chain_head_header|p2p_peers|txpool_pending|txpool_queued'
        action: keep
```

## Error semantics

| Status | Meaning |
|---|---|
| `400` | Invalid JSON / OTLP structure, or corrupt snappy/protobuf body |
| `401` | Missing or invalid API key |
| `403` | Key lacks the `metrics:write` scope |
| `409` | `NODE_UNRESOLVED` — node unknown, ambiguous, or not owned by the key |
| `413` | Batch exceeds the per-request sample cap |
| `415` | OTLP protobuf content type (send JSON, or use the remote-write endpoint) |
| `429` | Per-key quota exceeded |

A `200` response reports `{ ok, nodeId, stored, mappedCount, droppedCount }`.
`stored: false` means every sample in the batch was unmapped and dropped.

## Notes & limits of the TS decode path

- The remote-write decoder (`dashboard/lib/ingest/remote-write.ts`) is pure
  TypeScript: snappy *block* format (not framed) plus a minimal protobuf wire
  reader for `WriteRequest`/`TimeSeries`/`Label`/`Sample`. No native or
  protobuf dependency is vendored into Next.js. Decompressed bodies are
  capped at 64 MiB.
- OTLP protobuf (`application/x-protobuf`) is not decoded; use JSON encoding
  or the remote-write endpoint.
- Metadata and exemplars in remote-write requests are ignored; histogram and
  summary OTLP data points fall through to the drop policy.
