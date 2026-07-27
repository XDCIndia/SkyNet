# Tx Impact Simulation on Security Alerts (#688)

When a transaction-bearing security alert fires, SkyNet simulates the flagged
transaction and attaches a balance/state-diff preview to the alert payload, so
operators can judge severity directly in the dashboard instead of copying the
hash into an external tool (the Tenderly gap from the round-3 competitive
analysis).

## How it works

1. **Trigger.** `fireContractEventAlert` (lib/alert-engine.ts) fires one alert
   per matched contract-watch log. After delivery it hands the alert to
   lib/tx-simulation.ts **fire-and-forget** — simulation never delays or
   breaks alert delivery.
2. **Simulation.** The transaction is replayed against its parent block's
   state (`blockNumber - 1`):
   - **Rich path** — `debug_traceCall` with the prestate tracer in diff mode:
     per-account balance changes, nonce/code/storage diffs.
   - **Fallback** — plain `eth_call` when the node does not expose `debug_*`
     (many hosted XDC endpoints don't): execution outcome (success / decoded
     revert reason) only, clearly marked as outcome-only.
   - **Unavailable** — tx not found, state pruned (non-archive node), or no
     RPC configured for the chain. Persisted as a row with status
     `unavailable` and the reason; the UI shows a clear status, not an error.
3. **Storage.** Results live in `skynet.alert_tx_simulations` (migration 187),
   keyed to the alert with cascade delete. `result` holds the machine-readable
   preview; `summary` is a one-line operator summary.
4. **UI.** The active-alerts list (/alerts) renders a "Tx impact simulation"
   panel (components/TxImpactPanel.tsx) on `contract_event` alerts with the
   execution outcome, balance moves, state diff, method and duration, plus a
   manual (re-)run button.

## Latency budget

One simulation is bounded by **8 s** (`SIMULATION_TIMEOUT_MS` in
lib/tx-simulation.ts); exceeding the budget records an `unavailable` row and
logs a warning. Because the engine triggers simulation after delivery and
fire-and-forget, simulation latency never delays alert delivery. Wall-clock
duration is stored per row (`duration_ms`) for auditing.

## API

- `GET /api/v1/alerts/{id}/simulations` — list previews for an alert (auth).
- `POST /api/v1/alerts/{id}/simulations` — run now; body `{ txHash?, chainId? }`
  (both optional; the hash is recovered from the alert message when omitted).
  Failed/unavailable runs return 200 with the persisted status row.
