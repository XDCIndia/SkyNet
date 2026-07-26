# Oracle / Price-Feed Deviation Monitor (Issue #753)

SkyNet compares prices across 2+ independent sources per watched asset —
CEX aggregators, DEX TWAP feeds, on-chain oracles — so operators know when
feeds disagree by a manipulation-scale margin, when a stablecoin drifts off
its peg, or when a feed simply stops answering.

## Watched assets & sources

The default watch list covers:

| Asset | Peg    | Sources (default)          |
|-------|--------|----------------------------|
| XDC   | —      | CoinGecko, CoinPaprika     |
| USDT  | $1.00  | CoinGecko, CoinPaprika     |

Every source is a plain HTTP JSON endpoint plus a dot-separated path to the
numeric price field, so any feed works — DEX TWAP endpoints, Chainlink-style
oracle proxies, exchange tickers. Override the whole list with
`PRICE_WATCH_ASSETS`, a JSON array of:

```json
[
  {
    "symbol": "USDC",
    "pegUsd": 1.0,
    "depegWarnPct": 0.5,
    "depegCriticalPct": 2,
    "sources": [
      { "name": "dex-twap", "kind": "dex", "url": "https://…", "path": "twap" },
      { "name": "oracle",   "kind": "oracle", "url": "https://…", "path": "answer" }
    ]
  }
]
```

`kind` is one of `cex`, `dex`, `oracle`. Each asset needs at least two
sources for a deviation verdict; with a single healthy source the asset is
reported as `insufficient_sources` and no divergence alert fires.

## How it works

The `OracleDeviationMonitor` background job (`lib/oracle-deviation.ts`,
wired in `services/background-jobs.ts`) runs every 5 minutes
(`PRICE_WATCH_INTERVAL_MS`). Each cycle it:

1. Probes every source of every watched asset, extracting the configured
   price field.
2. Computes the per-asset reference price as the **median** of the healthy
   sources, then each source's absolute deviation from it.
3. For assets with a peg, computes the reference price's drift from the peg
   target.
4. Upserts the latest per-source state into `skynet.price_feed_sources` and
   appends a sample to `skynet.price_deviation_history` (migration 162,
   7-day retention) for the deviation-over-time chart.

Disable it with `ENABLE_PRICE_WATCH=false`.

## Alert rules

Alerts are deduplicated by fingerprint (`oracle-<kind>-<asset>[-<source>]`)
and auto-resolve on recovery:

| Condition | Severity | Threshold |
|-----------|----------|-----------|
| Worst source deviates from the median reference | warning | `PRICE_DEVIATION_WARN_PCT` (default 2%) |
| Worst source deviates badly | critical | `PRICE_DEVIATION_CRITICAL_PCT` (default 5%) |
| Reference price drifts off the peg | warning | per-asset `depegWarnPct` (default 1%) |
| Reference price breaks the peg badly | critical | per-asset `depegCriticalPct` (default 3%) |
| A feed does not answer / malformed response | warning | any probe failure |

A severe depeg outranks a divergence verdict: when the sources diverge
*and* the median has broken the critical peg band, the asset is reported as
`severely_depegged`.

## API

`GET /api/v1/oracles` returns the per-asset status (reference price, worst
deviation, peg drift), the latest state of every source, and the deviation
history (`?historyHours=N`, default 24, max 168). Dashboard read requests
need no API key (same policy as `/api/v1/explorers`).
