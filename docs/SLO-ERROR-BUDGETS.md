# Validator SLO Error Budgets & Burn-Rate Alerting (Issue #639)

SRE-style service levels for validator uptime, built on per-epoch sealing
accountability (`skynet.sealing_stats`, migration 106 / issue #473).

## Concepts

- **SLO target** — the uptime a validator must hold, e.g. 99.5% of assigned
  sealing slots sealed over the compliance window.
- **Error budget** — `assignedSlots × (1 - target)`: how many missed slots
  the SLO tolerates over the rolling window (default 30 days). The budget is
  *exhausted* when missed slots exceed it.
- **Burn rate** — observed error rate ÷ allowed error rate. Burn 1.0 exhausts
  the budget in exactly the compliance window; burn 10 exhausts it in 3 days.
- **Multi-window alerting** (Google SRE pattern) — a severity only fires when
  BOTH a short and a long window confirm it, filtering short-lived spikes:

  | Severity | Condition (default thresholds) | Intent |
  |----------|--------------------------------|--------|
  | critical | burn ≥ 10 over the fast (~6h) **and** slow (~3d) windows | page |
  | warning  | burn ≥ 2 over both windows | ticket |
  | ok       | anything else, including missing window data | — |

Windows are measured in epochs (XDPoS 2.0: 900 blocks ≈ 30 min → 48
epochs/day; fast window = 12 epochs, slow window = 144 epochs).

## API

```
GET /api/v1/validators/slo?masternode=0x...&target=99.5&days=30
```

- `masternode` — optional; filter to one validator (0x- or xdc-prefixed).
- `target` / `days` — optional per-request overrides of the configured SLO.
- Auth: dashboard read or API key, like the other `/api/v1` reads.

Response `data` contains the resolved `config`, the epoch `windows`, one
entry per validator (`budget`, `burnRate.fast/slow/severity`, sorted
worst-first) and a `summary` (`exhaustedBudgets`, `alertingValidators`,
`worstSeverity`). Missing tables degrade gracefully: `storageReady: false`
when `skynet.sealing_stats` is absent, `config.source: "env"` when
`skynet.validator_slo_configs` is absent.

## Alerting

While a validator is warning/critical the route keeps one deduped row in
`skynet.alerts` (fingerprint `validator-slo-burn-<address>`, rule type
`validator-slo-burn`); the alert is re-activated on recurrence and resolved
when the burn rate returns to ok. Alert writes never block the read path.

## Configuration

Per-scope SLO targets live in `skynet.validator_slo_configs` (migration 206);
scope `'network'` is the default, a lowercase 0x address overrides it for one
validator:

```sql
INSERT INTO skynet.validator_slo_configs (scope, target_pct, window_days)
VALUES ('network', 99.50, 30);
```

Environment fallbacks (used when the table/row is missing):

| Variable | Default | Meaning |
|----------|---------|---------|
| `VALIDATOR_SLO_TARGET_PCT` | `99.5` | Uptime target percent |
| `VALIDATOR_SLO_WINDOW_DAYS` | `30` | Compliance window (1-90) |
| `VALIDATOR_SLO_FAST_BURN` | `10` | Burn rate for critical |
| `VALIDATOR_SLO_SLOW_BURN` | `2` | Burn rate for warning |

## Caveats

- Uptime is measured as *sealed share of assigned slots*; it needs the
  sealing-accountability backfill (issue #473) to have run.
- Epoch timing assumes ~2s blocks; windows drift if real block time differs.
