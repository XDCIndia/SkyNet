# Testnet Spammer, Stress Campaigns & Chaos Drills (Issue #756)

SkyNet ships three small, dependency-free tools for proving XDC **testnet**
resilience: a transaction spammer that generates paced load, scheduled stress
campaigns that sequence load phases, and chaos drills that inject faults and
verify detection/recovery. All three share one library and a hard safety
rule: **nothing here will ever run against XDC mainnet (chainId 50).**

## Components

| Piece | Location |
|---|---|
| Shared core (spammer, campaigns, drills — pure/injectable) | `dashboard/lib/testnet-stress.ts` |
| Spammer CLI | `scripts/testnet-spammer.ts` |
| Campaign CLI | `scripts/stress-campaign.ts` |
| Chaos-drill CLI | `scripts/chaos-drill.ts` |
| Versioned scenario/campaign/drill repo | `benchmarks/scenarios/*.json` |
| Unit + CLI tests | `dashboard/__tests__/lib/testnet-stress.test.ts`, `dashboard/__tests__/scripts/testnet-stress-cli.test.ts` |

## Safety model

- The spammer calls `eth_chainId` before sending anything and **refuses to
  run on chainId 50 (XDC mainnet)** or when the chain id cannot be
  determined. Scenarios may additionally pin `allowedChainIds` (e.g. `[51]`
  for Apothem); declaring 50 there is a validation error.
- Spam payloads are **pre-signed raw transactions signed offline** from a
  faucet-funded testnet key and passed via `--payloads <file>`. No private
  keys are ever read by the tools, and no payloads are committed to the repo
  (add your payloads file to `.gitignore`).
- Guardrails cap tx counts, TPS, concurrency, payloads, phases and steps so a
  fat-fingered scenario cannot wedge a runner.

## Spammer — `spam-scenario/v1`

```json
{
  "specVersion": "spam-scenario/v1",
  "scenarioId": "self-transfer",
  "version": 1,
  "seed": "skynet-756-self-transfer-v1",
  "txCount": 500,
  "targetTps": 10,
  "concurrency": 8,
  "timeoutMs": 10000,
  "payloads": [],
  "allowedChainIds": [51]
}
```

Payload selection is deterministic — a pure function of
`(scenarioId, version, seed, payloads)` via the shared seeded PRNG (#462) —
so runs are reproducible. Sends are paced to `targetTps` with in-flight
submissions capped at `concurrency`.

```bash
# Plan only (no endpoint needed):
npx tsx scripts/testnet-spammer.ts \
  --scenario benchmarks/scenarios/spam-self-transfer.v1.json \
  --payloads payloads.json --dry-run

# Live run against Apothem:
npx tsx scripts/testnet-spammer.ts \
  --scenario benchmarks/scenarios/spam-self-transfer.v1.json \
  --endpoint https://rpc.apothem.network \
  --payloads payloads.json --out result.json
```

The run emits `spam-run-result/v1`: accepted/error counts, error rate,
achieved TPS, p50/p95/p99 accept latency and the top 5 RPC errors.

## Stress campaigns — `stress-campaign/v1`

A campaign is a timed phase sequence (`ramp-up` → `hold` → `spike` →
`cooldown`) plus an optional recurring schedule (`anchor` + `intervalMinutes`).
`nextCampaignStart()` / `campaignStartsBetween()` compute upcoming runs;
`--run` executes the phases sequentially through the spammer.

```bash
# Show shape + next scheduled start:
npx tsx scripts/stress-campaign.ts \
  --campaign benchmarks/scenarios/campaign-nightly-soak.v1.json

# Execute now:
npx tsx scripts/stress-campaign.ts \
  --campaign benchmarks/scenarios/campaign-nightly-soak.v1.json --run \
  --endpoint https://rpc.apothem.network --payloads payloads.json --out campaign.json
```

Each phase becomes its own spam scenario (seed `campaignSeed:phaseName`), so
phases are independently reproducible. When the campaign sets
`maxErrorRatePct`, the run is scored `pass`/`fail` and the CLI exits 2 on
failure — usable as a CI/scheduled-job gate. To run campaigns on the
schedule itself, invoke the CLI from cron/systemd timers at the computed
start times (the CLI prints the next one).

## Chaos drills — `chaos-drill/v1`

A drill scripts fault injection over named RPC endpoints:

| Step | Meaning |
|---|---|
| `probe` / `expectHealthy` | endpoint must answer `eth_blockNumber` |
| `fault` / `heal` | apply / clear a fault via the fault controller |
| `expectOutage` | endpoint must stop answering within `withinSec` |
| `expectRecovery` | endpoint must answer again within `withinSec` |
| `wait` | pause `durationSec` |

```bash
# Simulated faults (default) — fully runnable in CI:
npx tsx scripts/chaos-drill.ts \
  --drill benchmarks/scenarios/drill-endpoint-blackout.v1.json

# Real fault-injection control plane (POST/DELETE {base}/faults/<target>):
npx tsx scripts/chaos-drill.ts \
  --drill <file> --fault-api http://localhost:8474
```

The runner emits `chaos-drill-result/v1` with per-step evidence (ok, detail,
timestamps) and a `pass`/`fail` verdict (exit 2 on fail). Outstanding faults
are always healed on exit; cleanup failures are reported separately and do
not rewrite the verdict of the planned steps.
