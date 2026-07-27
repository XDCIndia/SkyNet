# ADR-004: Predictive Failure — Statistical Forecasting, No ML Infrastructure

- **Status:** Accepted
- **Date:** 2026-07-27
- **Issue:** [#426 — Predictive Failure Engine](https://github.com/XDCIndia/SkyNet/issues/426)
- **Deciders:** SkyNet maintainers (XDCIndia), delegated architecture authority
- **Category:** Architecture / Observability

---

## 1. Context

#426 asks to "replace the current rule-based diagnostics with a real ML model"
trained on 90 days of heartbeat data, predicting disk-full, sync-stall,
peer-drop and CPU/memory exhaustion 2–4 hours ahead.

The issue's premise is **out of date**. Verified:

- **Stall prediction already ships and is not rule-based.** `lib/stall-predictor.ts`
  describes itself as a "Pure heuristic forecaster (v1, **no ML**)": it fits a
  linear regression over block-advance rates, derives a decay slope and
  zero-crossing ETA, cross-checks against the fleet median, emits
  `none|watch|predicted` with `etaMinutes`, and persists to
  `skynet.stall_predictions` (migration 104) with a `stall_occurred` column for
  outcome feedback. Shipped as #478.
- **`ml/anomaly_detector.py` cannot run.** It is a standalone scikit-learn
  Isolation Forest querying `node_metrics(time, cpu_pct, mem_pct, disk_pct)`.
  The live schema uses `collected_at`, `cpu_percent`, `memory_percent`,
  `disk_percent`. Confirmed by grep: the script references `cpu_pct` and `time`,
  neither of which exists. Nothing imports it and no job invokes it.
- **Disk-full prediction does not exist anywhere.** `grep` across
  `dashboard/lib` and `dashboard/services` for disk ETA/runway/projection logic
  → **0 hits**. `lib/alert-engine.ts` treats disk as a flat threshold. Note
  #103 claims "disk growth with disk-full prediction" — that claim is false.

So the framing is inverted: the thing the issue wants replaced (rules) has
already been replaced for one failure mode by statistics, and the highest-value
gap (disk-full) has no coverage at all, ML or otherwise.

## 2. Assessment

Committing to real ML means new operational surface this stack does not have:
model artifacts, versioning, a training pipeline, retraining cadence, drift
monitoring, and a serving path — inside a Next.js/Postgres deployment whose
build and migration paths both broke today. The existing `ml/` script is not a
starting point; it would need its queries rewritten before it executed once.

Meanwhile `stall-predictor.ts` demonstrates that a transparent statistical
forecaster with an outcome-feedback table is sufficient, explainable to
operators, and already trusted in production. Disk exhaustion in particular is
close to linear over hours and is the failure mode least in need of a model.

Retention supports either path (90 days raw + hourly warm tier per
`lib/metric-retention.ts`), so data is not the constraint — operational
capacity is.

## 3. Options Considered

**Option A — build real ML.** Rejected: 6–8 dev-weeks, net-new operational
surface, unjustified when three of four target failure modes have no
*statistical* baseline yet.

**Option B — re-scope to statistical forecasting, extend the proven pattern
(selected).**

**Option C — close as already-done.** Rejected: stall is covered, but
disk-full, peer-drop and resource exhaustion genuinely are not.

## 4. Decision

**Re-scope #426 from "ML engine" to "extend statistical failure forecasting to
the uncovered failure modes", reusing `lib/stall-predictor.ts`'s approach.**

Replacement scope, in priority order:

1. **Disk-full ETA** — linear regression over `disk_percent` from
   `node_metrics`/`node_metrics_hourly`, projected to 100%. Highest value,
   lowest effort, currently zero coverage. (**S–M**)
2. **`GET /api/v2/predictions`** — unified read surface returning
   `{nodeId, dimension, level, eta, confidence}`, with stall predictions folded
   in from the existing table so consumers have one endpoint. (**S**)
3. **Dashboard risk card** listing upcoming predicted failures. (**S**)
4. **Alert-rule integration** so predictions can fire alerts, mirroring how
   stall predictions already flow. (**M**)
5. **Peer-drop and resource-exhaustion forecasters** — same pattern, only after
   1–4 are in production and disk-full accuracy has been observed. (**M** each)

Each forecaster must persist predictions with an outcome column, as migration
104 does, so accuracy is measurable rather than asserted.

**Explicitly ruled out:** trained ML models, a training/retraining pipeline,
model serving, and any new Python runtime in the deploy path. Revisit only if a
statistical forecaster demonstrably underperforms on a failure mode *and* there
is capacity to own model operations.

**Additionally: delete `ml/anomaly_detector.py` and `ml/requirements.txt`.**
Dead, unrunnable code that reads as a working feature and misled this issue's
own framing. If Isolation Forest anomaly detection is wanted later it should be
re-specified against the real schema.

## 5. Consequences

### Positive

- Closes the real gap (disk-full) in days rather than weeks.
- Extends a pattern already proven and trusted in production.
- Predictions stay explainable — an operator can see *why* an ETA was given,
  which a model would obscure.
- Removes dead code that actively misinforms.

### Negative / accepted risks

- Linear extrapolation will miss non-linear failures (a disk filled by a sudden
  log flood). Accepted: flat thresholds already catch the acute case; this adds
  early warning, not a replacement.
- #426 as originally written is **not** delivered. Anyone expecting a trained
  model should read this ADR.
- Deleting `ml/` loses prototype work — recoverable from git history.

### Follow-ups

- [ ] Re-scope and retitle #426 (**done in this ADR's issue comment**)
- [ ] Disk-full ETA forecaster + tests (**S–M**)
- [ ] `/api/v2/predictions` unifying stall + disk (**S**)
- [ ] Delete `ml/anomaly_detector.py`, `ml/requirements.txt` (**S**)
- [ ] Correct the false "disk-full prediction" claim in #103's body (**S**)

## 6. References

- `dashboard/lib/stall-predictor.ts`, `dashboard/migrations/104_stall_predictions.up.sql`
- `dashboard/app/api/v1/nodes/[id]/stall-risk/route.ts`, `dashboard/services/background-jobs.ts`
- `dashboard/lib/metric-retention.ts` (retention tiers)
- Dead code: `ml/anomaly_detector.py`
