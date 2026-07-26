# Gas Oracle (Issue #494)

`GET /api/v1/gas/oracle` — tiered XDC gas price estimates with 90% confidence
intervals. Public, cached 30 seconds.

## Response

```json
{
  "network": "mainnet",
  "chainId": 50,
  "unit": "Gwei",
  "slow":     { "price": 0.25, "ci90": { "low": 0.2, "high": 0.3 } },
  "standard": { "price": 0.5,  "ci90": { "low": 0.4, "high": 0.6 } },
  "fast":     { "price": 1.0,  "ci90": { "low": 0.8, "high": 1.2 } },
  "rpcGasPrice": 0.5,
  "utilization": 0.31,
  "congestionMultiplier": 1,
  "sampleSize": 42,
  "modelVersion": "v1-percentile-ci",
  "computedAt": "2026-07-26T00:00:00.000Z",
  "cacheTtlSeconds": 30
}
```

Query params: `?network=mainnet|apothem` or `?chainId=50|51`.

## Methodology (`dashboard/lib/gas-oracle.ts`, model `v1-percentile-ci`)

- **Samples.** Node-reported `gasPrice` values from `skynet.node_metrics`
  (last 10 minutes, positive values only, max 500) plus the live
  `eth_gasPrice` RPC reading as one extra sample. Non-positive / non-finite
  samples are dropped — node-reported strings are treated as hostile.
- **Tiers.** `slow` = p25, `standard` = p50, `fast` = p75 of the sample
  distribution (continuous percentile, linear interpolation).
- **90% CI.** Non-parametric order-statistic interval: for `n` sorted samples
  the p-th percentile sits near rank `(n+1)·p`; the interval spans ranks
  `± 1.645·√(n·p·(1−p))` (binomial normal approximation), clamped to the
  observed sample range. The CI therefore widens when samples are few or
  dispersed and never escapes the observed data.
- **Congestion.** `utilization` = mean `gas_used/gas_limit` over the 50 most
  recent `skynet.stats_blocks` rows for the chain. Above 50% utilization the
  `standard`/`fast` tiers scale linearly (`1 + (u − 0.5)`, capped at 1.5×) as
  a heuristic stand-in for EIP-1559 base-fee pressure, which XDC clients do
  not yet expose consistently. `slow` is never scaled.
- **Degradation.** RPC failure → estimate from DB samples only
  (`rpcGasPrice: null`). DB failure or zero samples → static defaults
  (0.25 / 0.5 / 1.0 Gwei) with `fallback: true` (and `degraded: true` on DB
  failure). The endpoint always answers 200 so wallet integrations never
  hard-fail.

## Caching

30s in-memory cache per network with in-flight dedup (`withCacheMem`), plus
`Cache-Control: public, s-maxage=30`.

## Out of scope (follow-ups from #494)

Backtest job (`skynet.gas_oracle_backtest`), per-horizon inclusion
probabilities (70/90/95/99% × 1/5/15 blocks), mempool-depth input, and the
`/stats` gas panel are part of the full roadmap item and are not in this
increment. `/api/v1/gas/price` remains untouched as the legacy endpoint.
