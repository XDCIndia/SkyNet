# Public Validator Health Scorecard (Issue #430)

A public, composite health score (0–100, graded A–F) for every XDC validator,
merged from three independent public signals.

## Scoring

| Component | Weight | Source | Score |
|-----------|--------|--------|-------|
| Sealing uptime | 60 | `skynet.sealing_stats` (migration 106) | sealed share of assigned slots over the window; `null` when no slots assigned |
| Penalty history | 25 | `skynet.penalty_events` (migration 105) + live penalized set | 100 − 25 per `penalized` transition in the window, floored at 0; 0 while currently penalized |
| Live status | 15 | XDPoS masternode set (RPC) | active 100 / standby 60 / penalized 0 / unknown 50 |

The composite is a weighted average over the components that have evidence:
when a validator has no sealing rows the uptime weight is redistributed
pro-rata, so absence of evidence is never scored as 0% or 100%. `unknown`
live status (RPC outage) scores neutral (50) so an infrastructure hiccup on
our side does not tank every validator's grade.

Grades: **A ≥ 90, B ≥ 80, C ≥ 70, D ≥ 60, F < 60**.

The scoring math lives in `dashboard/lib/validator-health-scorecard.ts` as
pure functions; the API route owns querying/auth/caching.

## API

```
GET /api/v1/validators/health-scorecard?days=30&address=0x...&network=mainnet
```

- `days` — scoring window in days, 1–90 (default 30; 48 epochs/day at
  900-block, ~2s epochs).
- `address` — optional; filter to one validator (0x- or xdc-prefixed).
- `network` — network for the live masternode set (default `mainnet`).
- Auth: dashboard read or API key, like the other `/api/v1` reads.

Response `data` contains ranked `validators` (best-first, each with `score`,
`grade`, `uptimePct`, per-component scores with human-readable `detail`,
live `stake`/`owner` when available), a `summary` (`averageScore`,
`gradeDistribution`, `healthyCount` A/B, `atRiskCount` D/F,
`penalizedCount`) and per-source health flags.

Every source degrades independently and the endpoint still answers 200:

- missing `sealing_stats` → `storageReady: false`, uptime omitted from scores
- missing `penalty_events` → `penaltiesReady: false`, zero penalty events
- unreachable chain RPC → `chainAvailable: false`, status `unknown`

## UI

`/masternodes/scorecard` (nav: Monitor → Validator Health) renders the
scorecard with summary cards, grade/status badges, a 7/30/90-day window
selector, address search and grade filtering, and surfaces the
degraded-source flags as a warning banner. Rows link through to the
per-validator detail page `/masternodes/[address]`.

Related: [SLO-ERROR-BUDGETS.md](./SLO-ERROR-BUDGETS.md) (issue #639) builds
burn-rate alerting on the same sealing data; the scorecard is the
public-facing complement.
