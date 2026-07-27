# ADR-008: Canary Manager — Surface the Shipped Gate Engine, Not a New Feature

- **Status:** Accepted
- **Date:** 2026-07-27
- **Issue:** [#415 — Safe Change Rollouts / Canary Node Manager](https://github.com/XDCIndia/SkyNet/issues/415)
- **Deciders:** SkyNet maintainers (XDCIndia), delegated architecture authority
- **Category:** Architecture / Product

---

## 1. Context

#415 asks for a guided workflow: pick a version/config, apply to canary nodes,
watch health and sync, compare against a control fleet, recommend continue or
rollback.

Almost all of the engine already exists and has never been visible. Verified:

- `dashboard/lib/rollout-gate.ts` (issue #731) implements
  `selectCanaryCohort()` — deterministic hash-based cohort selection, stable
  across runs — plus `evaluateNodeHealth()` (block lag, peer count, RPC latency,
  target version reached) and `evaluateGate()` aggregating to
  `passed | failed | halted`, failing **closed** on missing metrics.
- `dashboard/migrations/180_rollout_health_gates.up.sql` persists every gate
  evaluation to `skynet.rollout_health_gates`: cohort, threshold snapshot,
  per-node verdict JSON, healthy percent, FK'd to `upgrade_plans`.
- `dashboard/app/api/v1/upgrades/plans/[id]/gate/route.ts` exposes it: `GET`
  lists gate history, `POST` (admin) evaluates now and persists.
- `skynet.upgrade_plans` already models `strategy IN ('rolling','canary','blue-green')`.
- **#412's UI merged today (#780) offers canary as a strategy option** —
  `app/upgrades/page.tsx` has `<option value="canary">` and a canary colour —
  **but never calls the gate API.** Confirmed: no reference to the gate route,
  no gate history, no evaluate action.

So an operator can create a canary plan and cannot see a single gate verdict.

## 2. Assessment

Measured against #415's own workflow steps:

| #415 step | State |
|---|---|
| Select new version or config | shipped (`upgrade_plans`, #780 form) |
| Apply to canary node(s) | shipped (`selectCanaryCohort`, command queue) |
| Watch health and sync behaviour | shipped (`evaluateNodeHealth`) |
| Compare against control fleet | **partial** — cohort is compared against its own thresholds, not against a separate non-upgraded control group |
| Recommend continue or rollback | **verdict shipped, action missing** |

Two genuine gaps remain:

1. **No UI.** The entire system is invisible; only someone reading SQL or
   curling an admin endpoint knows it exists.
2. **No version rollback primitive.** The `rollback` action in
   `app/api/v2/nodes/[id]/actions/route.ts` means *roll the chain head back* via
   `debug_setHead` — destructive consensus surgery gated behind
   `DASHBOARD_ALLOW_ROLLBACK`. It does **not** mean "revert this node to its
   previous client version", and the command queue's allowed set
   (`restart|update|add_peers|remove_peers|run_diagnostic`) has no
   version-downgrade command. "Recommend rollback" therefore has nothing to
   invoke.

This is not a duplicate of #412 — #412 was plan CRUD and execution; #415 is the
safety gate around it — but it is roughly 10% of the size the issue implies.

## 3. Options Considered

**Option A — close as duplicate of #412.** Rejected: the gate engine is a
distinct concern and its UI genuinely does not exist. Closing would bury the
fact that a whole shipped subsystem is unreachable.

**Option B — re-scope to "surface the existing gate engine, add continue and a
version-rollback primitive" (selected).**

**Option C — build as written, including a control-fleet comparison.** Deferred
in part: control-group comparison is a real enhancement but not required to make
the shipped engine usable, and it should not gate visibility.

## 4. Decision

**Re-scope #415 from "build a canary manager" to "surface the shipped rollout
gate and complete the continue/rollback actions". Keep it open and separate from
#412.**

Replacement scope, in order:

1. **Gate visibility in `/upgrades`** — for a plan, show cohort, gate history
   from `GET /api/v1/upgrades/plans/[id]/gate`, per-node verdicts, and healthy
   percent; add an "Evaluate now" action calling `POST`. **Zero new backend
   logic.** Deliverable in ~3 days and the single highest-value slice, because it
   makes an already-tested subsystem usable. (**S–M**)
2. **"Continue to fleet" action** — on a passing gate, dispatch `update`
   commands to the plan's remaining nodes via the existing command queue. (**M**)
3. **Version-rollback primitive** — add an explicit downgrade command to the
   command queue's allowed set, distinct from the chain-head `rollback`. This is
   a **prerequisite** for "recommend rollback" to mean anything, and it needs its
   own care: the agent must be able to reinstall a prior client version. (**M**)
   The naming collision with the existing `rollback` action is a trap; the new
   command must be unambiguous (e.g. `revert_version`) and documented.
4. **Control-fleet comparison** — deferred to a follow-up. Compare canary cohort
   health against a matched non-upgraded subset rather than against static
   thresholds. (**M**, not blocking 1–3.)

## 5. Consequences

### Positive

- Turns a fully-implemented, tested, invisible subsystem into a usable feature
  for a few days of UI work — the best effort-to-value ratio in the open set.
- Records why "recommend rollback" cannot ship first: the primitive is missing.
- Keeps the safety gate conceptually separate from plan CRUD.

### Negative / accepted risks

- #415's headline ("Safe Change Rollouts") remains only partly true until item 3
  lands; the title should reflect the narrower scope.
- Item 3 touches the agent's update path, which is the same area as the
  #772/#699 agent contract work — coordinate to avoid a third parallel
  definition of "update a node".
- Deferring control-fleet comparison means gate verdicts stay
  threshold-relative, which can pass a cohort during a fleet-wide degradation.
  Accepted for now; documented as a known limitation.

### Follow-ups

- [ ] Re-scope and retitle #415 (**done in this ADR's issue comment**)
- [ ] Gate history + evaluate action in `/upgrades` (**S–M**)
- [ ] "Continue to fleet" wired to the command queue (**M**)
- [ ] `revert_version` command primitive, agent-side included (**M**)
- [ ] Follow-up issue for control-fleet comparison (**S** to file)

## 6. References

- `dashboard/lib/rollout-gate.ts`, `dashboard/migrations/180_rollout_health_gates.up.sql`
- `dashboard/app/api/v1/upgrades/plans/[id]/gate/route.ts`
- `dashboard/app/upgrades/page.tsx` (merged #780; canary option, no gate usage)
- Naming collision: `dashboard/app/api/v2/nodes/[id]/actions/route.ts` (`rollback` = `debug_setHead`)
