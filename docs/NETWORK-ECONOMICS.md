# Network Economics Dashboard + Price Overlay (#674)

Fee/revenue economics for the XDC network: fees per day and per epoch in XDC
and USD, masternode rewards issued vs fees burned, net issuance, and a
toggleable XDC/USD price overlay on the health charts so market events can be
visually correlated with congestion/stall incidents.

## Components

| Piece | Path |
|-------|------|
| Storage (migration 200) | `dashboard/migrations/200_network_economics.{up,down}.sql` |
| Pure computation layer | `dashboard/lib/network-economics.ts` |
| Daily ingestion cron | `POST /api/cron/network-economics` |
| Economics API | `GET /api/v1/economics` |
| Price series API | `GET /api/v1/economics/price` |
| Dashboard page | `/economics` |
| Price overlay toggle | `/analytics` health chart ("USD price" button) |

## Data flow

1. **Market feed** — `/api/cron/network-economics` pulls the XDC/USD market
   chart from CoinGecko (`/coins/xdc-network/market_chart`) and upserts one
   row per day into `skynet.xdc_price_daily`.
2. **Chain rollup** — the same cron rolls indexed chain data up into
   `skynet.network_economics_daily`:
   - gas used / tx counts from `skynet.chain_blocks` (chain indexer, #679);
   - average gas price from `skynet.node_metrics` samples (same source the
     gas oracle uses);
   - epoch rewards from `skynet.reward_ledger` (#477), attributed to days via
     the epoch checkpoint block timestamp;
   - USD valuation at the day's ingested price.
3. **Serving** — `/api/v1/economics` returns the daily series plus summary
   totals; `?granularity=epoch` computes a per-epoch fee/reward series live
   (capped at the most recent 500 epochs). `/api/v1/economics/price` returns
   the daily price series for the overlay.

Both cron upserts key on the day, so repeated calls the same day just
refresh values (idempotent).

## Fee and burn model

XDC has no reliably exposed EIP-1559 base fee, so fees are estimated as
`gas_used × average sampled gas price`. The burned share of fees is
operator-configured because burn behavior is network/version specific:

```bash
# Share of transaction fees treated as burned (0..1, default 0)
XDC_FEE_BURN_FRACTION=0
```

Rewards-vs-burned compares masternode reward issuance against that burned
share; net issuance = rewards − burned.

## Operating the cron

Call daily with the `CRON_SECRET` bearer token:

```bash
curl -X POST https://xdc.openscan.ai/api/cron/network-economics \
  -H "Authorization: Bearer $CRON_SECRET"
```

Query params: `?days=N` (lookback, default 30, max 365), `?chain_id=50`
(50 = mainnet, 51 = apothem). The cron tolerates missing source data (chain
indexer not caught up, empty reward ledger) — days without chain activity
are skipped rather than zero-filled.

## Price overlay on health charts

The `/analytics` metric charts (uptime, peers, latency, …) have a "USD
price" toggle. While on, the daily XDC/USD series is aligned onto the
chart's time axis (step interpolation — each point gets the latest price at
or before it) and drawn as a dashed line on its own scale, so market events
line up visually with congestion and stall incidents. Overlay failures
degrade to "no overlay" and never break the chart.

## API examples

```bash
# Daily economics for the last 30 days
curl https://xdc.openscan.ai/api/v1/economics?range=30d

# Per-epoch fee/reward series
curl 'https://xdc.openscan.ai/api/v1/economics?range=7d&granularity=epoch'

# Price series for the overlay
curl https://xdc.openscan.ai/api/v1/economics/price?range=90d
```
