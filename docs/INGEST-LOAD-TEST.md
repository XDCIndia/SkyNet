# Ingest load test (staging only)

`dashboard/scripts/ingest-load-gen.mjs` simulates many agents POSTing heartbeats to `/api/v1/nodes/heartbeat` and prints a JSON report (sent, accepted, rejected, errors, latency p50/p95/p99).

**Use a staging dashboard only.** The tool writes fake nodes into the target database. It refuses `stats.xdcindia.com` and `skynet.xdcindia.com` (plus any host in `LOADGEN_DENY_HOSTS`) unless you pass `--i-know`. Do not pass `--i-know` against production.

```bash
LOADGEN_API_KEY=<staging key> node dashboard/scripts/ingest-load-gen.mjs \
  --target https://staging.example.com \
  --nodes 200 --interval-ms 5000 --duration 60 \
  --client-mix geth=60,erigon=30,reth=10 --bad-ratio 0.05
```

| Flag | Default | Meaning |
|---|---|---|
| `--target` | required | Base URL of the staging dashboard. |
| `--nodes` | 50 | Fake agents (each gets a random UUID and chain id). |
| `--interval-ms` | 5000 | Delay between heartbeats per agent. |
| `--duration` | 60 | Seconds to run. |
| `--client-mix` | geth 60, erigon 20, reth 10, nethermind 10 | Weighted client types. |
| `--bad-ratio` | 0 | Share (0 to 1) of payloads with an invalid `nodeId`, expected to be rejected. |
| `--path` | `/api/v1/nodes/heartbeat` | Endpoint path. |

Raise `--nodes` until `rejected` (beyond the bad share), `errors` or p99 latency climbs: that is the ingest ceiling. Ethstats WebSocket load is not covered; see `dashboard/scripts/ethstats-random-test.mjs` for a single-node ethstats smoke test.
