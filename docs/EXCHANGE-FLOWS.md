# Exchange Reserve, Whale-Flow and Dormancy Monitoring (Issue #676)

Monitoring of labeled exchange hot/cold wallets (reserve levels and sharp
drawdowns), large native-XDC transfers (whale flows, classified by whether
an exchange wallet is the counterparty), and dormant-wallet wakes. A sudden
exchange-reserve bleed, a large inflow to an exchange hot wallet, or an
early-investor wallet waking after months of silence are all sell-pressure
or incident signals an operator wants paged.

## How it works

The `ExchangeFlowsPoller` background job (`lib/exchange-flows.ts`, wired in
`services/background-jobs.ts`) runs every 60 s
(`EXCHANGE_FLOWS_INTERVAL_MS`). Disable it with
`ENABLE_EXCHANGE_FLOWS=false`. Storage lives in migration 204
(`skynet.exchange_wallets`, `skynet.exchange_reserve_snapshots`,
`skynet.whale_flow_events`, `skynet.dormancy_watches`,
`skynet.exchange_flow_state`).

Per chain with at least one active watch, per cycle:

1. **Exchange reserves** — `eth_getBalance` for every active exchange
   wallet is appended to `skynet.exchange_reserve_snapshots` (the reserve
   time series behind the panel). A drop at or above the wallet's
   `reserve_drop_threshold_pct` (0 = disabled) between consecutive polls
   fires an `exchange_reserve` alert. The first successful poll baselines
   without alerting.
2. **Whale flows** — blocks since the shared per-chain cursor
   (`exchange_flow_state.last_scanned_block`, bounded at 250 blocks per
   cycle) are scanned for large native-XDC transfers. A transfer to/from a
   watched exchange wallet at/above that wallet's `whale_threshold_wei`
   (0 = chain-wide default, `WHALE_FLOW_DEFAULT_THRESHOLD_XDC`, 100,000 XDC
   out of the box) is recorded as `exchange_inflow` / `exchange_outflow`;
   any other transfer at/above the default is recorded as `whale_transfer`.
   New rows fire a `whale_flow` alert; the `(chain_id, tx_hash, flow_type)`
   dedup key makes re-scans idempotent. The first cycle for a chain
   baselines the cursor at the chain tip — no historical catch-up scan, so
   a fresh deploy never fires a burst of stale alerts.
3. **Dormancy** — the same scan checks every sender against
   `skynet.dormancy_watches`. The first observed send baselines
   `last_active_*` without alerting (dormancy before the watch existed
   cannot be proven); a later send at/above `min_amount_wei` after a gap of
   >= `dormant_after_days` fires a `dormancy_wake` alert.

The upstream XDC RPC is known to 502/403, so no RPC or DB failure crashes
the job: a failed chain marks its exchange wallets errored (`last_error` +
`consecutive_failures`) and they recover automatically on the first
successful poll.

## Watchlist management

Entries are configurable without code changes (admin token required):

```
POST /api/v1/exchange-flows/wallets
{
  "address": "0x…",                    # xdc… prefix accepted too
  "label": "Hot wallet 1",
  "exchange": "example-ex",
  "chain_id": 50,                      # 50 mainnet | 51 apothem
  "reserve_drop_threshold_pct": 25,    # 0 disables reserve alerts
  "whale_threshold_xdc": 50000,        # 0 = chain-wide default
  "severity": "warning"                # critical | warning | info
}

POST /api/v1/exchange-flows/dormancy
{
  "address": "0x…",
  "label": "Early investor",
  "chain_id": 50,
  "dormant_after_days": 90,
  "min_amount_xdc": 0,                 # sends below this don't count
  "severity": "warning"
}
```

`GET` lists each watchlist, `PATCH ?id=` updates
labels/thresholds/severity/is_active, `DELETE ?id=` removes an entry
(reserve snapshots cascade; whale-flow history and fired alerts are kept).

## Alerts

All three kinds fire through the canonical alert engine (same fingerprint
dedup, silences and delivery path as metric rules) and are one-shot events
— they do not auto-resolve:

| Condition | Rule type | Default severity |
|-----------|-----------|------------------|
| Exchange wallet balance drop ≥ `reserve_drop_threshold_pct` | `exchange_reserve` | per wallet (default warning) |
| Large transfer to/from an exchange wallet, or ≥ the chain-wide whale threshold | `whale_flow` | per wallet (default warning) |
| Watched address sends after ≥ `dormant_after_days` of silence | `dormancy_wake` | per watch (default warning) |

## Dashboard

`GET /api/v1/exchange-flows` returns the panel data — every watched
exchange wallet with its latest balance and the last 24 h of reserve
snapshots, the 100 most recent whale-flow events, and every dormancy watch
with its last-activity bookkeeping. Dashboard read requests are served
without an API key, like `/api/v1/treasury`.
