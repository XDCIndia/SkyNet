# Explorer Freshness Watchdog (Issue #703)

SkyNet monitors the public XDC explorer/indexer APIs so operators know when
an explorer stops answering or its indexed height falls behind the chain —
the failure mode where users think their transaction is missing.

## Monitored explorers

| Explorer   | Default API URL                | Env override               |
|------------|--------------------------------|----------------------------|
| xdcscan    | `https://api.xdcscan.com/api`  | `EXPLORER_XDCSCAN_URL`     |
| blocksscan | `https://api.xdcscan.io/api`   | `EXPLORER_BLOCKSSCAN_URL`  |

Both expose the Etherscan-compatible `module=proxy&action=eth_blockNumber`
endpoint, which returns the latest block the explorer has indexed. Optional
API keys: `EXPLORER_XDCSCAN_API_KEY`, `EXPLORER_BLOCKSSCAN_API_KEY`.

## How it works

The `ExplorerWatchdog` background job (`lib/explorer-watchdog.ts`, wired in
`services/background-jobs.ts`) runs every 5 minutes
(`EXPLORER_WATCHDOG_INTERVAL_MS`). Each cycle it:

1. Reads SkyNet's chain tip — the fleet max `block_height` over the last 10
   minutes of `skynet.node_metrics`.
2. Probes each explorer's `eth_blockNumber` API, recording reachability,
   latency, and the latest indexed block.
3. Upserts the latest state into `skynet.explorer_watchdog` and appends a
   sample to `skynet.explorer_watchdog_history` (migration 140, 7-day
   retention) for the lag-over-time chart.

Disable it with `ENABLE_EXPLORER_WATCHDOG=false`.

## Alert rules

Alerts are deduplicated by fingerprint (`explorer-<kind>-<explorer>`) and
auto-resolve on recovery:

| Condition | Severity | Threshold |
|-----------|----------|-----------|
| Indexed height lags chain tip | warning | `EXPLORER_LAG_WARN_BLOCKS` (default 100 blocks) |
| Indexed height lags chain tip badly | critical | `EXPLORER_LAG_CRITICAL_BLOCKS` (default 900 blocks) |
| API does not answer / malformed response | warning | any probe failure |

When SkyNet has no recent fleet metrics there is no chain tip to compare
against; explorers are assessed on reachability alone and no lag alert
fires.

## API & dashboard

`GET /api/v1/explorers` returns the per-explorer state plus the lag history
(`?historyHours=N`, default 24, max 168). Dashboard read requests need no
API key (same policy as `/api/v1/snapshots`).

The **Explorer Freshness** panel on the Network page
(`components/ExplorerFreshnessPanel.tsx`) polls the endpoint every 60 s and
shows per-explorer status, lag in blocks, API latency, and a lag-over-time
chart.
