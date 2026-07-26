# Treasury Watch + Multisig Config-Drift Monitor (Issue #758)

Read-only monitoring of labeled foundation and ecosystem wallets (Safes and
plain EOAs): balances, large outflows, and — critically — Safe configuration
drift such as owner swaps, threshold drops, module additions, or guard
changes. A silent threshold change on a foundation multisig is how treasury
drains are staged, so it pages at `critical` by default.

## How it works

The `TreasuryWatchPoller` background job (`lib/treasury-watch.ts`, wired in
`services/background-jobs.ts`) polls every active wallet in
`skynet.treasury_wallets` (migration 163) every 60 s
(`TREASURY_WATCH_INTERVAL_MS`). Disable it with
`ENABLE_TREASURY_WATCH=false`.

Per wallet and cycle:

1. **Balance / large-outflow tracking** — `eth_getBalance` is compared
   against the stored balance. A drop at or above
   `outflow_threshold_wei` (0 = disabled) fires a `treasury_outflow` alert
   with amount, wallet label and destination. To attribute a destination,
   the blocks since the previous poll are scanned for direct transfers from
   the wallet; Safe-executed transfers are internal calls (the top-level
   sender is an owner/relayer EOA), so those report destination `unknown`.
2. **Safe config-drift detection** (`wallet_type = 'safe'`) — the current
   config is read via `eth_call`: `getOwners()` and `getThreshold()`
   (required), `getModulesPaginated()` and `getGuard()` (optional — absent
   on older Safe versions; a failed optional call marks the field unknown
   and excludes it from drift comparison). The first successful read stores
   a baseline without alerting; afterwards any owner-set, threshold, module
   or guard change fires a `treasury_config_drift` alert describing old vs
   new config. The latest snapshot is persisted for the dashboard panel.

The upstream XDC RPC is known to 502/403, so no RPC or DB failure crashes
the job: a failed wallet is marked errored (`last_error` +
`consecutive_failures`) and retried next cycle.

## Watchlist management

Entries are configurable without code changes via
`/api/v1/treasury/wallets` (admin token required):

```
POST /api/v1/treasury/wallets
{
  "address": "0x…",                  # xdc… prefix accepted too
  "label": "XDC Foundation Ops",
  "chain_id": 50,                    # 50 mainnet | 51 apothem
  "wallet_type": "safe",             # safe | eoa
  "outflow_threshold_xdc": 100000,   # 0 disables outflow alerts
  "severity": "critical"             # critical | warning | info
}
```

`GET` lists the watchlist, `PATCH ?id=` updates
label/type/threshold/severity/is_active, `DELETE ?id=` removes a wallet
(alerts already fired are kept as history).

## Alerts

Both kinds fire through the canonical alert engine (same fingerprint dedup,
silences and delivery path as metric rules) and are one-shot events — they
do not auto-resolve:

| Condition | Rule type | Default severity |
|-----------|-----------|------------------|
| Owner/threshold/module/guard change on a watched Safe | `treasury_config_drift` | per wallet (default critical) |
| Balance drop ≥ `outflow_threshold_wei` | `treasury_outflow` | per wallet (default critical) |

## Dashboard

The **Treasury Watch** page (`/treasury`,
`app/treasury/page.tsx`) polls `GET /api/v1/treasury` every 60 s and shows
each watched wallet's balance, Safe config summary (owners, threshold,
modules, guard), last config change, and any errored state. Wallets can be
added and removed from the page (admin token).
