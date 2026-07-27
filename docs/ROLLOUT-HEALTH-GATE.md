# Post-Upgrade Rollout Health Gate (#731)

Canary cohort verification for upgrade rollouts. After a canary cohort is
upgraded, the health gate re-checks the cohort's post-upgrade telemetry and
returns a verdict that must gate the fleet-wide rollout.

## Flow

1. Create an upgrade plan (`POST /api/upgrades`, strategy `canary`) targeting
   a set of nodes.
2. Upgrade the canary cohort.
3. Evaluate the gate: `POST /api/v1/upgrades/plans/{id}/gate`
   (admin API key). The server picks the canary cohort — a deterministic
   subset of the plan's nodes (stable-hash ordering, default 10%, min 1
   node) — pulls each node's latest `skynet.node_metrics` sample and scores
   it against the gate thresholds.
4. Proceed with the fleet rollout only on `status: "passed"`. Re-check the
   full fleet afterwards with `POST .../gate` and `{"cohort": "fleet"}`.

## Verdicts

| Status   | Meaning                                                          |
| -------- | ---------------------------------------------------------------- |
| `passed` | healthyPercent ≥ minHealthyPercent — rollout may proceed          |
| `failed` | cohort evaluated, too many unhealthy nodes — block the rollout    |
| `halted` | nothing to verify (empty cohort / zero metric samples) — block    |

The gate **fails closed**: missing or stale metrics, unknown block height or
peer count, and unparseable client versions all count as unhealthy; a cohort
with no telemetry at all yields `halted`, never `passed`.

## Per-node checks (defaults)

- **Target version** — `client_version` ≥ plan `target_version`
  (`requireTargetVersion`, disable per-run via thresholds).
- **Freshness** — metrics no older than `windowMinutes` (10).
- **Sync state** — `is_syncing` must be false.
- **Block lag** — within `maxBlockLag` (25) of the cohort tip.
- **Peers** — `peer_count` ≥ `minPeerCount` (3).
- **RPC latency** — `rpc_latency_ms` ≤ `maxRpcLatencyMs` (2000).
- **Pass bar** — `minHealthyPercent` (100) of the cohort must be healthy.

`POST` accepts `{ cohort, canaryPercent, canarySize, thresholds, evaluatedBy, notes }`;
`thresholds` overrides are clamped — hostile values fall back to defaults
instead of weakening the gate.

## API

- `GET  /api/v1/upgrades/plans/{id}/gate` — gate history for a plan (dashboard read or API key).
- `POST /api/v1/upgrades/plans/{id}/gate` — evaluate now and record (admin).

Every evaluation is persisted to `skynet.rollout_health_gates`
(migration `180_rollout_health_gates`) with the thresholds in force, the
full per-node verdict JSON, and who triggered it — the audit trail for why a
rollout was allowed to proceed or was blocked.

Gate math lives in `dashboard/lib/rollout-gate.ts` as pure functions; see
`dashboard/__tests__/lib/rollout-gate.test.ts` for the behavioral contract.
