# RPC Capacity Metering — Issue #704

Meters RPC capacity in **compute units (CU)** with consumer attribution,
burn-rate alerts, and a public latency leaderboard.

## CU weighting

Every metered call is charged compute units based on its JSON-RPC method
(`lib/rpc-capacity.ts`). Cheap reads cost 1 CU; heavy calls cost more:

| Method(s)                                   | CU  |
| ------------------------------------------- | --- |
| `eth_blockNumber`, `eth_chainId`, `eth_syncing`, `eth_gasPrice` | 1 |
| `eth_getBalance`, `eth_getTransactionCount` | 2   |
| block/transaction lookups                   | 3   |
| `eth_call`, `eth_estimateGas`, `eth_sendRawTransaction`, `eth_getStorageAt` | 5 |
| `eth_getLogs`                               | 20  |
| `debug_*`, `trace_*` (namespace prefixes)   | 50  |

CU is always computed **server-side** — ingest clients never name their own
price. Override individual weights with `RPC_CU_WEIGHTS`
(comma-separated `method=weight`, e.g. `eth_call=10,debug_=100`). Values must
be integers in 1–10000; malformed entries are dropped.

## Ingest — consumer attribution

```
POST /api/v1/network/rpc-capacity        (API key required)
{ "events": [
  { "consumer": "integrator-a", "method": "eth_getLogs",
    "ok": true, "latencyMs": 250, "endpointUrl": "https://rpc.xdc.org", "ts": "..." }
] }
```

- Max 500 events per batch; invalid events are rejected individually and
  counted in the `rejected` field.
- `consumer` is the attribution label (API-key id, integrator slug);
  `^[a-zA-Z0-9_.:@-]{1,128}$`.
- Rows persist to `skynet.rpc_meter_events` (migration 182).

## Aggregates + burn-rate alerts

```
GET /api/v1/network/rpc-capacity?window=24h&consumer=integrator-a
```

Returns per-consumer attribution (requests, CU, CU share, error rate, top
methods), per-method CU totals, and the burn rate vs the hourly budget:

- `RPC_CU_BUDGET_PER_HOUR` (default 100000) — sustainable CU budget.
- `RPC_CU_BURN_WARNING_RATIO` (default 1.0), `RPC_CU_BURN_CRITICAL_RATIO`
  (default 2.0) — severity thresholds on `rate / budget`.

After every ingest the 1h burn rate is evaluated; while over budget a
deduped alert lives in `skynet.alerts` (fingerprint
`rpc-capacity-burn-rate`), auto-resolved when the rate drops back under the
warning ratio.

## Public latency leaderboard

```
GET /api/v1/network/rpc-latency-leaderboard?window=24h     (no auth)
```

Ranks the probed public XDC RPC endpoints (from `skynet.rpc_probe_results`,
see #491/#702) by p50 latency — fastest first — with uptime and p95/p99 tail
latency. Endpoints without successful probes in the window are listed
unranked at the end. Synthetic TCP/keyword check rows (#686) are excluded.
