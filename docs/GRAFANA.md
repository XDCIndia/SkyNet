# Grafana Dashboard for SkyNet

SkyNet ships a dashboard-as-code Grafana dashboard covering fleet health,
ethstats ingest rates, WebSocket connections, the DB pool, the alert engine,
stats-view latency, synthetic RPC probes, and stall predictions.

- Generator: [`grafana/scripts/gen-grafana-dashboard.mjs`](../grafana/scripts/gen-grafana-dashboard.mjs)
- Committed output: [`grafana/dashboards/skynet-overview.json`](../grafana/dashboards/skynet-overview.json)

The JSON is generated — **do not hand-edit it**. Edit the generator and run:

```bash
node grafana/scripts/gen-grafana-dashboard.mjs          # regenerate
node grafana/scripts/gen-grafana-dashboard.mjs --check  # CI drift guard
```

A vitest suite (`dashboard/__tests__/grafana/dashboard.test.ts`) verifies the
committed JSON matches the generator and that every PromQL expression
references metric names actually exposed by the prom-client registry.

## Metric sources

SkyNet is three Node processes, each exposing its own prom-client registry:

| Process | Scrape target | Auth |
|---|---|---|
| Next.js dashboard | `https://skynet.xdcindia.com/api/v1/metrics` | **Bearer API key required** (#483) |
| `ws-server.ts` | `http://<host>:9106/metrics` | Bearer if `METRICS_BEARER_TOKEN` set |
| `ethstats-server.ts` | `http://<host>:9107/metrics` | Bearer if `METRICS_BEARER_TOKEN` set |

The standalone servers' metrics ports are configurable via `WS_METRICS_PORT`
and `ETHSTATS_METRICS_PORT`.

### Bearer token requirement

`/api/v1/metrics` exposes process internals (heap, GC, event-loop lag) and DB
timing, so it requires the same Bearer API-key auth as the other `/api/v1/*`
routes. The token must be one of the comma-separated `API_KEYS` values of the
dashboard deployment. Do **not** commit the key — hand it to Prometheus via
`bearer_token_file`:

```yaml
# prometheus.yml
scrape_configs:
  - job_name: skynet-dashboard
    scheme: https
    metrics_path: /api/v1/metrics
    bearer_token_file: /etc/prometheus/secrets/skynet_api_key  # one of API_KEYS
    static_configs:
      - targets: ['skynet.xdcindia.com']
    scrape_interval: 30s

  - job_name: skynet-ws
    metrics_path: /metrics
    bearer_token_file: /etc/prometheus/secrets/metrics_token   # METRICS_BEARER_TOKEN, if set
    static_configs:
      - targets: ['ws-server:9106']
    scrape_interval: 30s

  - job_name: skynet-ethstats
    metrics_path: /metrics
    bearer_token_file: /etc/prometheus/secrets/metrics_token   # METRICS_BEARER_TOKEN, if set
    static_configs:
      - targets: ['ethstats-server:9107']
    scrape_interval: 30s
```

A ready-to-edit starting point lives in
[`monitoring/prometheus.yml`](../monitoring/prometheus.yml).

If `METRICS_BEARER_TOKEN` is unset, the standalone endpoints serve metrics
without auth — acceptable only on a private monitoring network (a warning is
logged at startup). Set the variable anywhere the port is reachable from
untrusted networks.

## Grafana datasource

Add a **Prometheus** datasource pointing at your Prometheus server
(**Connections → Data sources → Add → Prometheus**), e.g.:

- URL: `http://prometheus:9090`
- No special auth needed on the Grafana side — the bearer token requirement
  above is between Prometheus and SkyNet, not between Grafana and Prometheus.

## Importing the dashboard

1. Grafana → **Dashboards → New → Import**.
2. Upload `grafana/dashboards/skynet-overview.json` (or paste its contents).
3. When prompted, select your Prometheus datasource for `DS_PROMETHEUS`.
4. Click **Import**.

The dashboard is also provisioning-ready; mount the JSON and add a provider:

```yaml
# grafana/provisioning/dashboards/skynet.yaml
apiVersion: 1
providers:
  - name: skynet
    folder: SkyNet
    type: file
    options:
      path: /var/lib/grafana/dashboards
```

## Key series

Defined in `dashboard/lib/metrics.ts`:

| Metric | Type | Labels | Emitted by |
|---|---|---|---|
| `skynet_http_requests_total` | counter | route, method, status | dashboard |
| `skynet_http_request_duration_ms` | histogram | route, method, status | dashboard |
| `skynet_db_query_duration_ms` | histogram | query | dashboard |
| `skynet_cache_requests_total` | counter | key_prefix, result | dashboard |
| `skynet_errors_total` | counter | type | dashboard |
| `skynet_db_pool_clients` | gauge | state (total/idle/waiting) | dashboard |
| `skynet_alerts_fired_total` | counter | severity | alert engine |
| `skynet_alert_engine_runs_total` | counter | result (ok/error) | alert engine |
| `skynet_rpc_probes_total` | counter | endpoint, region, result | RPC probe runner |
| `skynet_rpc_probe_duration_ms` | histogram | endpoint, region | RPC probe runner |
| `skynet_stall_predictions_total` | counter | level (watch/predicted) | stall predictor |
| `skynet_ws_connections` | gauge | — | ws-server |
| `skynet_ws_broadcasts_total` | counter | channel | ws-server |
| `skynet_ethstats_events_total` | counter | event | ethstats-server |
| `skynet_nodejs_*` | mixed | — | all processes (prom-client defaults) |

Note: label values that originate from node-reported wire data are allowlisted
before reaching a metric label (e.g. unknown ethstats event names fold into
`event="other"`), so hostile input cannot mint unbounded label cardinality.

## Per-masternode consensus series (#1164)

Set `METRICS_MASTERNODE_ENABLED=true` (default off) and `/api/v1/metrics`
also exports, labelled by `address` only:
`xdc_masternode_{signing_rate,stake_xdc,rewards_total,penalties,status,round_timeouts,epoch}`
plus `xdc_chain_epoch_number` / `xdc_chain_round` and the existing
`skynet_masternode_missed_seal_streak`. `xdc_masternode_balance_xdc` is
registered but has no data source yet (no samples).

Cardinality: only the latest-epoch masternode set (active + standby +
penalized) is exported, capped at `METRICS_MASTERNODE_MAX` (default 150) per
metric. Data absent from its source table is omitted, never exported as 0.
Results are cached 15 s. `lib/prometheus.ts` reads these series from the job
named by `PROMETHEUS_JOB_MASTERNODE` (default `skynet-dashboard`, the job in
`monitoring/prometheus.yml`).

Dashboards `skynet-consensus`, `skynet-operator`, `skynet-rewards` are generated
by `node grafana/scripts/gen-grafana-dashboard.mjs` (`--check` for drift) and
provisioned from `grafana/provisioning/` by the compose `monitoring` profile.
