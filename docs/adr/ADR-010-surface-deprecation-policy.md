# ADR-010: Surface Deprecation Policy — Removal Is Cheap, Unowned Surface Is Not

- **Status:** **Proposed** — the thresholds in §4 are the owner's call, not mine
- **Date:** 2026-08-03
- **Issue:** [#887 — Surface census and reduction](https://github.com/XDCIndia/SkyNet/issues/887), item 4
- **Deciders:** SkyNet maintainers (XDCIndia)
- **Category:** Process / Product scope

---

## 1. Context

#887 measured the maintained surface against the capacity maintaining it:

| | measured |
|---|---|
| pages | 68 |
| API routes | 317 |
| `lib/` + `services/` modules | 252 |
| in-process background jobs | 36 |
| effective capacity | ~1.5–2 FTE (ADR-009's arithmetic) |

Item 4 asks for *"a documented rule for how surface gets removed, so re-adding it requires a user, not an impulse."*

The census (`docs/SURFACE-CENSUS.md`) found the shape of the problem is not merely size — it is **surface nobody feeds**:

- **114 of 169** base tables hold zero rows (67%)
- **101** of those have writer code that has never fired; **13** have no `INSERT` anywhere in the repo
- **6** tables are queried by live route handlers but do not exist in the database at all — their DDL sits in directories the migration runner never scans (#1042). One of them, `bootnodes`, returned **HTTP 500 on every request, unauthenticated**, for as long as that was true (#1041)
- **6 of 68** pages depend entirely on zero-row tables
- **31 of 317** routes depend entirely on empty or missing tables
- **12 of 13** `app/v2/` pages are exact path duplicates of `app/` pages

This is the mechanism behind the recurring defect class the roadmap was built around: features shipped faster than the telemetry to feed them, so absent data gets rendered as healthy. Every empty table is a page that looks like it works.

## 2. Decision

**Surface is removed by default when nobody owns it.** Four rules.

### Rule 1 — Removal is the cheap direction

Deleting a page or route is reversible: it is in git, and restoring it is one `git revert`. Keeping unowned live surface is *not* free — it costs incident-response attention across 317 routes, it must be reasoned about in every security audit, and it accumulates the absent-data defect class.

So the burden of proof sits on **keeping**, not on removing. "It might be useful someday" is not a reason to keep; a named user is.

### Rule 2 — A feature needs a user, not an audience

A page may only be added or retained if someone can name **who uses it** — a person, a team, or a documented external consumer. Not an implied audience.

The census named six pages whose implied audiences have no evidence of a single user (`marketplace`, `portfolio`, `token-unlocks`, `network/consensus`, `peers/census`, `security/scorecard`). Implying an audience is how a single-operator dashboard acquired pages for traders, finance teams, and SRE organisations.

### Rule 3 — No page may present unfed data as data

If a page's data source has no writer, the page must say so, using the `unmeasured` contract in `lib/measured-contract.ts` — where an unmeasured state **must** carry a `reason` naming the actual cause. A page that renders an empty table as zeros, or as a healthy score, is a correctness bug and not merely dead weight.

This rule is enforceable today, not aspirational: `__tests__/lib/table-writer-guard.test.ts` fails when a table gains a reader with no writer, and `__tests__/integration/schema-references.integration.test.ts` fails when code references a relation `migrations/` does not create. Both are shrink-only allowlists.

### Rule 4 — Removal is announced, then done

1. Open an issue naming the surface and the evidence (zero usage, unfed source, duplicate).
2. Wait a stated window (§4) for anyone to claim ownership.
3. If unclaimed, delete in one PR that removes the page/route, its tests, and any `lib/` module left with no other caller.
4. Record it in a one-line changelog entry, so re-adding it is a visible decision rather than an impulse.

Re-adding removed surface requires satisfying Rule 2 — which is the entire point of writing this down.

## 3. Consequences

**Good.** The maintained surface trends toward what is used. Incident response reasons over fewer routes. The absent-data class shrinks, because unfed surface is removed rather than decorated.

**Bad, and worth stating.** A deletion will eventually remove something a person quietly relied on. Rule 4's announcement window is the mitigation, and `git revert` is the remedy — but it *will* happen, and that cost is accepted deliberately rather than assumed away.

**Not addressed.** This policy does not decide the fate of any specific page. That is #887 item 3, and it needs item 1's usage data first.

## 4. Open — thresholds the owner must set

Deliberately unset, because guessing these would make the policy look decided when it is not:

1. **Ownership-claim window.** 7 days? 30? Long enough to be fair, short enough to finish.
2. **"Unused" definition.** Zero requests over what period, excluding health checks and self-traffic? Item 1's instrumentation has never collected a row — `skynet.api_usage_events` has a read route and aggregate/quota logic but **no writer** — so this cannot be measured yet at all.
3. **The `app/` vs `app/v2/` duplication.** 12 of 13 v2 pages duplicate v1. One tree should win. ADR-002 declares a canonical UI tree; whether that decision still stands, and which tree it favours, is a prerequisite for deleting the other.
4. **Whether `mobile/`, `ml/` and the two SDKs are in scope.** `mobile/` carries 27 npm advisories that would need an Expo major-version jump to clear (#990), and nothing in this repo builds, tests or ships it — no root `package.json`, no CI job, no deploy step references it.

   **Correction, 2026-08-04.** The first revision of this ADR said *"`mobile/`'s product was closed as not-required in #432"*. That was a misreading on my part and is withdrawn. #432 is **"Mobile Incident Commander"** — a *feature expansion* on top of the existing app (push notifications, one-tap restart, offline cache, biometric login). It was closed for **capacity**, citing ADR-009's ~2.5–3× oversubscription, and says explicitly: *"This is a scope decision, not a judgement that the idea is bad… Reopen if it becomes a priority."* So it declined the **next increment**, not the existing directory.

   Evidence the app is not abandoned: commit `f4bcdc6` (#983/#1015, **2026-08-03**) — *"stop baking dashboard API key into mobile bundle"* — landed **six days after** #432 closed. A security fix of that kind presupposes someone runs the app against a real dashboard with a real key, which is the *named user* Rule 2 asks for rather than an implied audience.

   This matters for how Rule 1 applies here: the burden of proof sits on keeping, but for `mobile/` that burden appears to have been met. On the evidence, "keep and record the 27 as an accepted build-time-tooling risk" is better supported than either deleting it or spending a seven-major-version migration on advisories that never reach the shipped bundle. Still the owner's threshold to set.

## 5. Related

- ADR-002 — canonical UI tree (prerequisite for the v1/v2 decision)
- ADR-009 — roadmap oversubscription arithmetic this policy responds to
- #883 — the measured/unmeasured contract Rule 3 depends on
- #1042 — six tables referenced but never created
- `docs/SURFACE-CENSUS.md` — the evidence base
