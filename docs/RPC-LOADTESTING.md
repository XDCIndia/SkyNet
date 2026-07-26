# RPC Load-Testing Harness & Benchmark Reproducibility (Issue #754)

SkyNet ships a small, dependency-free load-testing harness for XDC JSON-RPC
endpoints plus a reproducibility spec that makes benchmark runs comparable
across endpoints, client versions and time.

## Components

| Piece | Location |
|---|---|
| Runner core (scenarios, deterministic schedule, runner, summaries, export) | `dashboard/lib/rpc-loadtest.ts` |
| Standalone CLI runner | `scripts/rpc-loadtest.mjs` |
| Versioned scenario repo | `benchmarks/scenarios/*.json` |
| Result ingestion / history API | `POST` / `GET /api/v1/network/loadtests` |
| Persistence | migration 164, `skynet.rpc_loadtest_runs` |

## Scenario spec — `rpc-loadtest/v1`

A scenario is a versioned JSON document:

```json
{
  "specVersion": "rpc-loadtest/v1",
  "scenarioId": "read-heavy",
  "version": 1,
  "seed": "skynet-754-read-heavy-v1",
  "totalRequests": 600,
  "concurrency": 8,
  "timeoutMs": 10000,
  "fixtures": { "blockNumber": "0x3938700" },
  "mix": [
    { "method": "eth_blockNumber", "params": [], "weight": 40 },
    { "method": "eth_getBlockByNumber", "params": ["{{fixture:blockNumber}}", false], "weight": 25 }
  ]
}
```

- `scenarioId` — lowercase slug; stable across revisions.
- `version` — integer, bumped whenever the mix, fixtures or shape changes.
  Old versions stay in `benchmarks/scenarios/` so historical runs remain
  reproducible (`<scenarioId>.v<version>.json`).
- `seed` — pinned PRNG seed. Never change a seed without bumping `version`.
- `fixtures` — pinned values (block numbers, contract addresses, hashes)
  referenced from params via `"{{fixture:name}}"`, substituted recursively
  (nested objects/arrays too). Pinning fixtures is what keeps every runner
  on identical request bytes.
- `mix` — weighted method entries; sampling probability is
  `weight / Σ weights`.

## Reproducibility spec

Two runs are comparable iff they share `(scenarioId, version, seed)`. The
request schedule is a **pure function** of the scenario:

1. Seed string: `` `${scenarioId}@v${version}:${seed}` ``.
2. PRNG: FNV-1a 32-bit hash of the seed string feeding a mulberry32
   generator (identical implementation in `dashboard/lib/seeded-random.ts`
   and `scripts/rpc-loadtest.mjs`).
3. For each `seq` in `0 .. totalRequests-1`: draw `r = rand() * Σweights`
   and pick the first mix entry whose cumulative weight exceeds `r`.

Same scenario file ⇒ same ordered request list on any host, OS or runtime.
Only measured latencies/errors vary between runs.

Result documents are versioned separately: `rpc-loadtest-result/v1`
(`resultVersion` field), carrying the scenario identity, per-method and
overall aggregates (count, ok/error counts, error rate, min/mean/p50/p95/p99
latency, throughput) plus optional raw per-request `samples`.

## Running a benchmark

```bash
node scripts/rpc-loadtest.mjs \
  --scenario benchmarks/scenarios/read-heavy.v1.json \
  --endpoint https://rpc.xdc.org \
  --region eu-west-1 \
  --out result.json \
  --export export.json \
  --ingest https://skynet.example.com --key <api-key>
```

- `--out` — full run result (with raw samples). Default: stdout.
- `--export` — flat metric records (`skynet-benchmark-export/v1`) for the
  external benchmark pipeline: one record per
  `(method, metric)` with `value`/`unit`/`measuredAt`, overall rows tagged
  `method: "__all__"`.
- `--ingest` — POSTs the aggregates (samples stripped) to SkyNet; requires
  an API key. Stored in `skynet.rpc_loadtest_runs` (migration 164).
- `--requests` / `--concurrency` / `--timeout-ms` — ad-hoc overrides; note
  that overriding `totalRequests` changes the schedule length, so such runs
  are only loosely comparable to the pinned scenario.

## Ingested-run history

```
GET /api/v1/network/loadtests?scenario=read-heavy&endpoint=https://rpc.xdc.org&limit=20
```

Returns stored aggregate rows newest-first (`persisted: false` when
migration 164 has not been applied yet).
