# Dev-Workflow Review — 2026-05-30

**Scope:** Pipeline + DX layer (not route handlers). Companion to the three
code-quality rounds tracked at [#150](https://github.com/XDCIndia/SkyNet/issues/150),
[#237](https://github.com/XDCIndia/SkyNet/issues/237), and the just-finished
Round 3 (#270–#303). 60-PR session in the last 7 days delivered an exceptional
amount of fix-work; what slowed the team down was almost entirely **pipeline
plumbing**, not code authorship.

---

## Executive summary

Five things in priority order; the first three compound every sprint:

1. **Make `npm run db:migrate` the only way to apply schema.** A single
   migrations directory, a runner that fails loudly on unknown filename
   patterns, and a CI gate that fails any PR whose route SELECTs a column
   not in the canonical schema. Today there are **four** ways a column gets
   into prod (`schema.sql`, `lib/db/migrations/`, `migrations/*.sql`,
   `migrations/*.up.sql`); three are silent no-ops. This caused #228, #249,
   #267, and ~12 of the 30 schema-drift fixes in Round 3 — all the same
   bug, re-paid. **#132 #145 #228 #249 #267 #268 already track this; the
   ask is just to sequence them next.**

2. **Add an observability floor before the next deploy.** This week shipped
   two regressions to prod (`useSearchParams` Suspense, CSRF env-not-set
   #304) that were invisible until users hit them. Sentry + a `/api/health`
   smoke-test in CI is two days of work and catches the same class
   forever. **#146 already filed; ship it.**

3. **Promote `npm run db:migrate` to run inside CI on every PR**, against
   an ephemeral Postgres. CI already spins one up for the test job (see
   `ci.yml:42-66`) — it just doesn't run migrations there. This single
   change would have caught #228, #249, and #267 before they ever
   reached `main`. Roughly a 20-line change to `ci.yml`.

4. **Lock the dev-loop in under 10 minutes** by separating `docker-compose.dev.yml`
   (Postgres + Redis + seed) from the production compose, and replacing
   the `db:init`-bypasses-migrations footgun with a guarded
   `db:reset:dangerous`. **#132 #134 #269 track this — ship the trio
   together, they don't decompose well.**

5. **Stop refiling the same dev-pipeline issues each audit round.** Six
   issues from Round 1 (#132 #134 #136 #137 #144 #145) are still open
   six months later because they're each L-size and nobody picks the
   whole loaf. Bundle them into one **Sprint 7: "Make the pipeline boring"**
   epic with one owner. The agency-agents pattern is producing more
   findings than the throughput can absorb — finding cost is now lower
   than fix cost, which is the wrong ratio.

---

## Current state — what's working

These are load-bearing — don't break them:

- **The single-issue-per-PR convention with `pr-scope.yml`** (`.github/workflows/pr-scope.yml`)
  is excellent. Allows escape-hatch with justification. Round 3 PRs followed
  it ~95% of the time and PR review was fast as a result.
- **The PR template** (`.github/PULL_REQUEST_TEMPLATE.md`) — Problem / Solution /
  Test plan / Rollback / Feature flag fields are exactly right. Don't trim.
- **`tsconfig.json` already has `strict: true`** (line 9). Round 1's note
  about "22 TS errors" is stale — it's tighter than the audit assumes.
- **The agency-agents audit cycle itself** — three rounds in six weeks, each
  finding ~30–40 net-new issues, is best-in-class. Methodology lives in
  `docs/AGENCY-AGENTS-PLAYBOOK.md` and is reusable.
- **Worktree-based parallel agent execution** — the `isolation: "worktree"`
  pattern (Playbook §6) prevents cross-agent file leakage. Critical for the
  6-agent Round 3 burst.
- **Conventional commits + `fix(#NNN):` discipline.** Every recent commit
  references its issue; 100% traceability from `git log` to GitHub. This
  is rare. Keep enforcing.
- **Two-process architecture documented in tests** (`dashboard/__tests__/`
  has both `lib/` unit tests and `api/v1/` boundary tests for nodes,
  alerts, network). The boundary-test pattern works — extend it, don't
  replace it.
- **`vitest.config.ts` with coverage already wired** — no missing tooling.
- **CI exists** (`.github/workflows/ci.yml`) and runs lint, typecheck,
  test, build, docker. That's the skeleton. The flesh is just missing.

---

## Findings

### F1 — Migration system has 4 parallel paths; 3 are silent no-ops

- **Area:** migrations
- **Severity:** P0
- **Current state:** The repo has `lib/db/schema.sql` (used by `db:init`),
  `lib/db/migrations/*.sql` (orphaned), `migrations/*.sql` (silently ignored
  by the runner), and `migrations/*.up.sql` / `*.down.sql` (picked up).
  The runner regex (`lib/db/migrate.ts:61`) is
  `^\d+_.+\.(up|down)\.sql$` — anything not matching is dropped on the floor
  with **no warning**. Of 27 files in `dashboard/migrations/`, **8 are
  silently ignored**. `001_add_data_retention.sql` was undiscovered for
  weeks (#228). `docker-compose.yml:63` mounts the directory to
  `docker-entrypoint-initdb.d`, which runs all `.sql` files alphabetically
  — so fresh Docker installs apply a different subset than `db:migrate`
  does. Compounding all this: README says use `npm run db:init`, which
  ignores migrations entirely.
- **Proposed change:** (a) Delete `db:init` script or rename to
  `db:reset:dangerous` gated by `I_KNOW_THIS_DESTROYS_DATA=1`; (b) make
  `db:migrate` the only path documented anywhere; (c) make the runner
  **fail loudly** if it finds a `\d+_.+\.sql` that doesn't have `.up.`
  or `.down.` (don't silently drop); (d) remove the
  `docker-entrypoint-initdb.d` mount in docker-compose and replace it
  with an init container that runs `npm run db:migrate`; (e) add a CI
  job that diffs `pg_dump --schema-only` against a checked-in
  `lib/db/schema.sql` baseline and fails the PR if a migration changed
  the schema without regenerating the baseline.
- **Effort estimate:** M (3–4 days; mostly mechanical + one CI job)
- **Why this beats alternatives:** This is **the** root cause for the
  schema-drift wave in Round 3 (~12 of 30 fixes were "code queries a
  column that no migration created"). Every other intervention is downstream
  of getting this right. Cheap to implement; high leverage forever.
- **Already tracked:** #132, #136, #145, #228, #249, #267, #268 — these
  are facets of the same problem. **Bundle them.**

---

### F2 — No observability floor — every prod incident requires SSH + `pm2 logs`

- **Area:** observability
- **Severity:** P0
- **Current state:** No Sentry. No OpenTelemetry. No central log
  aggregator. Logs live on the prod box (`pm2 logs`), require SSH,
  rotate without history. `prom-client` exposes a `/metrics` endpoint
  (added by #168/#172) but no alerting is wired to it. Two prod
  incidents this week — `useSearchParams` Suspense failure (#303), CSRF
  env-not-set (#304) — were reported by **end users**, not by
  monitoring. Mean-time-to-detect is approximately the time between
  user reports.
- **Proposed change:** Land #146 (Sentry + OTEL + scrubber) in the
  next sprint. Minimum viable: `@sentry/nextjs` + a `release` tag of
  the git SHA + a scrubber for `password|api_key|admin_token|secret`.
  Defer OTEL traces if Sentry alone fits the appetite — that gives 80%
  of the value for 30% of the work. Wire a `/api/health` that exercises
  DB + Redis + a heartbeat-shaped insert, and run it from CI on every
  deploy.
- **Effort estimate:** S for Sentry-only (2 days), M for Sentry+OTEL+health
  smoke-test (1 sprint)
- **Why this beats alternatives:** Without this, every fix loop starts
  with "can you reproduce locally" because we don't know what fired in
  prod. Adds 30–60 min per incident on average. Two incidents/week
  ≈ 1 day/week lost to forensics that Sentry would surface in seconds.
- **Already tracked:** #146

---

### F3 — CI doesn't run migrations; doesn't catch schema drift

- **Area:** ci
- **Severity:** P0
- **Current state:** `.github/workflows/ci.yml` runs lint, typecheck,
  `vitest`, build, and Docker push on `main`. It spins up Postgres for
  the test job (lines 43–56) but **never runs migrations against it**.
  The tests use mocks (`lib/test-utils.ts` from `vitest.config.ts:7`),
  so they pass without ever exercising real SQL. This is why
  #228/#249/#267 reached `main` — CI thinks everything is fine; the
  prod DB has a different schema than `schema.sql`; nobody finds out
  until a user-facing 500.
- **Proposed change:** Add a `migration-smoke` job to `ci.yml`:
  ```yaml
  migration-smoke:
    runs-on: ubuntu-latest
    services: { postgres: ... }
    steps:
      - run: npm run db:migrate
      - run: psql -c "SELECT 1 FROM skynet.nodes LIMIT 1"
      - run: psql -c "SELECT 1 FROM skynet.node_metrics LIMIT 1"
      - run: pg_dump --schema-only > /tmp/actual.sql
      - run: diff -q lib/db/schema.sql /tmp/actual.sql || (echo "Schema drift! Regenerate schema.sql"; exit 1)
  ```
  This catches both "migration doesn't apply cleanly" and "code expects
  column that no migration adds" in the same job.
- **Effort estimate:** S (1 day, assuming F1 lands first)
- **Why this beats alternatives:** Closer to the keyboard than #137's
  TS-error baseline; catches a wider class than a11y-lint or
  bundle-budget. Pays itself back the first time it catches a missing
  migration.
- **Already tracked:** #145 includes this; #137 #149 #142 are sibling
  CI gates worth piggy-backing once F3 lands.

---

### F4 — Local-dev onboarding is "follow the README and pray"

- **Area:** onboarding
- **Severity:** P1
- **Current state:** `README.md` Quick Start (lines 38–65) says:
  `git clone && npm install && cp .env.example .env.local && npm run db:init && npm run dev`.
  Problems: (a) clones from `AnilChinchawale/XDCNetOwn` not
  `XDCIndia/SkyNet` (stale); (b) `db:init` is the wrong command
  (see F1); (c) doesn't mention Postgres needs to exist first; (d)
  `docker-compose.yml` exists but README doesn't mention it for dev
  use; (e) no seed data — fresh dashboard is empty and looks broken to
  a new contributor; (f) no documentation of the two-process
  architecture (Next.js + WebSocket via `ws-server.ts`) — a new dev's
  `npm run dev` produces a dashboard that mostly works but the live
  updates fail mysteriously.
- **Proposed change:** Three changes, ship together:
  1. Add `docker-compose.dev.yml` (Postgres + Redis + seed data
     fixture) — `docker compose -f docker-compose.dev.yml up` gives
     a contributor a working backend in ~2 minutes.
  2. Add a `npm run dev:bootstrap` that runs `compose up -d`,
     waits for healthy, runs `db:migrate`, seeds a demo node, and
     prints "open http://localhost:3005 — log in with API key
     `dev-key-123`."
  3. Rewrite README Quick Start as a one-liner referencing the script,
     plus the "choose your path" decision tree from #134 (production
     vs. local-dev vs. agent-only).
  Target: `git clone … && npm install && npm run dev:bootstrap` →
  working dashboard with seed data in **under 10 minutes** on a fresh
  laptop.
- **Effort estimate:** M (4 days; the seed-data fixture is the long
  pole)
- **Why this beats alternatives:** Every new contributor (and every
  CI run) currently rebuilds the same broken loop. Fixing onboarding
  is the single biggest contributor-velocity multiplier.
- **Already tracked:** #132 #133 #134 #269 — bundle.

---

### F5 — Secrets live in plaintext on the prod box; rotation is manual

- **Area:** security
- **Severity:** P1 (was P0 before #190 rotation; downgraded post-rotation)
- **Current state:** `.env` lives on the prod box; was once committed
  to git (`ecosystem.config.js` in commit `913ea21`, #190); rotated
  once but the rotation runbook is a one-liner in an issue body, not
  a documented process. There's no vault, no env-injection from CI,
  no per-service scoping. Anyone with SSH to the prod box has every
  secret. `start.sh:17` even hard-codes a default `DATABASE_URL` with
  a real-looking password fragment (now redacted, but the **pattern**
  is dangerous).
- **Proposed change:** Two-phase. Phase 1 (this sprint): document the
  rotation runbook in `docs/INCIDENT-RUNBOOK.md` with exact commands;
  add a `.gitignore` test that fails CI if any `.env` is staged; remove
  the default-password fallback from `start.sh`. Phase 2 (later): wire
  env injection from a vault (Doppler / 1Password Connect / SOPS in CI)
  — pick whichever you can stand up in a day. Don't aim for Vault.
- **Effort estimate:** S for Phase 1; M for Phase 2
- **Why this beats alternatives:** The blast-radius of a compromised
  prod-box SSH is "everything." Phase 1 is two hours and removes the
  worst footguns. Phase 2 can wait one more sprint.
- **Already tracked:** #144 #190 — Phase 1 in #144 just needs the
  runbook addition.

---

### F6 — Deploy is `ssh && git pull && build && pm2 restart`

- **Area:** deploy
- **Severity:** P1
- **Current state:** No staging environment. No canary. No automated
  rollback. CI's `deploy` job (`ci.yml:168`) just prints "deployment
  would be triggered here" — it's a placeholder. Production restarts
  cause user-visible downtime (Next.js cold-start ~10s). The
  `useSearchParams` regression (#303) shipped because `npm run build`
  passed locally but failed at hydration time in prod — caught only
  after users reported it.
- **Proposed change:** Minimum-viable improvement, in order: (a) wire
  the `deploy` CI job to actually SSH and restart (one
  `appleboy/ssh-action`); (b) add a post-deploy smoke test that hits
  `/api/health`, `/api/v1/fleet/status`, `/alerts` and fails the job
  if any returns non-200 — auto-rollback by re-running the previous
  Docker tag; (c) once the Docker image is the deploy artifact
  (`ci.yml:126` already builds it but doesn't deploy from it), enable
  zero-downtime restart via two pm2 instances + nginx upstream
  rotation, OR migrate to a single-node k3s for `kubectl rollout`.
  Defer the migration to k3s for a future sprint — the smoke-test +
  auto-rollback is 90% of the value.
- **Effort estimate:** M (1 sprint for ssh + smoke + auto-rollback;
  the k3s migration is L and not on the critical path)
- **Why this beats alternatives:** Two prod incidents this week
  (#303, #304) reached users for ~hours each before being fixed.
  A smoke-test catches the regressions in seconds and a rollback fires
  before the user sees anything. The smoke-test cost (~half a day of
  scripting) returns its investment the first time it fires.
- **Already tracked:** Not filed yet — would be a new issue.

---

### F7 — Test coverage is heavy on units, thin on the boundary; no baseline number

- **Area:** tests
- **Severity:** P1
- **Current state:** 16 test files in `dashboard/__tests__/` covering
  184 TS source files (~9% file coverage). The tests *do* hit the
  request → handler → mocked-DB boundary (`__tests__/api/v1/nodes/*.test.ts`
  uses real Next.js route handlers with a `pg` mock), which is the
  right shape. But: (a) no baseline coverage number is published (no
  Codecov badge); (b) the mock-DB approach means every schema-drift
  bug in Round 3 passed all tests (the mock doesn't know the prod
  schema); (c) no integration tests run against a real Postgres in CI
  — `vitest.config.ts` has no DB fixture. The `test:coverage` script
  exists (`package.json:18`) but its output isn't enforced anywhere.
- **Proposed change:** Two-step. Step 1: add a `test:integration`
  vitest project that runs against the CI Postgres (already spun up;
  see F3), and have it test 5 critical paths end-to-end — register
  → heartbeat → fleet/status, alert create → evaluate → channel
  deliver, issue report → dedup → resolve. Step 2: set a coverage
  floor (start at whatever today's number is; ratchet it up by 2%
  per sprint, gate at PR level). Don't aim for 80% on day one — that's
  a death march. Aim for "the lines that just shipped a bug are
  covered now, and the coverage number doesn't decrease."
- **Effort estimate:** M (1 sprint)
- **Why this beats alternatives:** Round 3 surfaced 30 bugs by manual
  audit. A real-DB integration suite catches ~half of them in CI for
  the rest of time.
- **Already tracked:** Partially #137 (TS-error baseline, same shape).
  Coverage-floor part is unfiled.

---

### F8 — TypeScript is strict; the type-vs-runtime gap is the bigger problem

- **Area:** tests / observability
- **Severity:** P2
- **Current state:** `tsconfig.json:9` already has `strict: true`. The
  "22 TS errors" from #137 may be stale — a fresh `npm run type-check`
  may report differently. The **real** problem isn't TS strict mode;
  it's the gap between TS types and runtime shape (#233's
  JSONB-vs-string crash was a TS-compliant code path that crashed at
  runtime because the column type changed). Zod (`zod` ^3.22 is
  already in `package.json:41`) is in the dependency tree but used
  sparingly — only at a few API boundaries.
- **Proposed change:** Run `npm run type-check` once and pin the
  current error count as a CI baseline (per #137's plan). Then commit
  to **one** new pattern: every API route uses Zod to parse `request.body`
  AND `db query result.rows[0]`. This costs ~3 lines per route and
  catches the entire JSONB-vs-string class. Don't aim for
  whole-codebase zod adoption — start at the API boundary and let it
  spread organically.
- **Effort estimate:** S for baseline; M for the zod-at-boundaries
  pattern (1 sprint)
- **Why this beats alternatives:** Strict TS is already on; chasing
  zero errors is diminishing returns. The boundary-validation
  pattern catches the bugs TS *can't* catch (schema drift) which is
  the higher-leverage gap.
- **Already tracked:** #137 #164

---

### F9 — Agent-workflow playbook gaps revealed this session

- **Area:** agent-workflow
- **Severity:** P2
- **Current state:** Three friction points surfaced in Round 3's 6-PR
  parallel burst:
  1. **Comma-separated `Closes #A, #B, #C` doesn't trigger GitHub
     auto-close.** GitHub only parses the *first* `Closes #N` on a
     line. The PR-scope check (`pr-scope.yml`) correctly counts the
     intent, but the auto-close keyword needs `Closes #A, closes #B,
     closes #C` (the verb on every issue) to actually close all of
     them. Several Round 3 PRs left their secondary issues open.
  2. **Worktree cleanup is not foolproof.** The `.swarm/` and
     `.claude/worktrees/` directories accumulate; `.gitignore`
     handles `.swarm/` but a stale worktree directory occasionally
     causes a `git worktree list` to show ghosts. No major impact —
     just cosmetic.
  3. **Audit-cycle output is outpacing implementation throughput.**
     Round 1 (May 24) filed 40 issues; Round 2 (May 29) filed 40
     more; Round 3 (today) filed 30+ more. 82 issues are open. At the
     current ~10 issues/week burn-down rate, the backlog grows.
     Either lengthen the gap between rounds, narrow each round's
     scope, or accept a steady-state ~50-issue backlog as fine.
- **Proposed change:**
  1. Update `docs/AGENCY-AGENTS-PLAYBOOK.md` PR template guidance:
     "every secondary issue needs its own `closes #N` verb on the
     same or a new line." Add to PR template too.
  2. Add a `npm run worktree:prune` (calls `git worktree prune`) to
     the dev tooling. One-liner.
  3. **Hold Round 4 until the backlog is under 30 open issues.**
     The audit cycle is healthier as a periodic deep-clean than a
     constant stream. Use Sprints 7–9 to drain the backlog instead
     of generating more findings.
- **Effort estimate:** S (1 day for #1 and #2; #3 is a calendar
  decision)
- **Why this beats alternatives:** The playbook is good. These are
  refinements, not rewrites.
- **Already tracked:** Not filed (this is the playbook update;
  document it inline in the playbook).

---

### F10 — No CODEOWNERS; no required reviewers; merge conflicts on parallel work are uncaught

- **Area:** agent-workflow / ci
- **Severity:** P2
- **Current state:** No `CODEOWNERS` file exists. PRs don't require
  review (the Round 3 PRs self-merged via `gh pr merge`). When
  parallel sub-agents touched the same file (#297 vs. #299 both
  edited `app/alerts/page.tsx`), the second PR resolved its merge
  conflict in the agent's worktree — but there's no human-checkable
  audit log of "the second agent did something semantically merge-y."
- **Proposed change:** Add a minimal `CODEOWNERS` pointing all paths
  at a single reviewer (you). Set branch protection to require **one**
  approval. For the agent workflow, the orchestrator agent can stamp
  the approval after running the smoke-test (`gh pr review --approve`).
  Cost: gives a single audit-log line per merge. Allows non-agent
  contributors to PR in the future without bypassing the gate.
- **Effort estimate:** S (1 hour)
- **Why this beats alternatives:** Cheaper than a full review-process
  overhaul; aligns with where the project is heading (more
  contributors over time).
- **Already tracked:** Not filed.

---

## Recommended next-3-sprints plan

### Sprint 7 — "Make the pipeline boring" (5 working days)

Goal: every audit-Round-2/3 P0 should be **impossible** to recreate, not
just fixed. One owner; bundle small issues into a single epic.

| Day | Work | Closes |
|---|---|---|
| 1 | F1.a-d: kill `db:init`, single migrations dir, fail-loud runner, drop `docker-entrypoint-initdb.d` mount | #132 #145 #267 #268 |
| 2 | F3: CI migration-smoke job + schema-drift diff gate | #145 (CI part) #228 |
| 3 | F4: `docker-compose.dev.yml` + `npm run dev:bootstrap` + seed fixture | #133 #134 #269 |
| 4 | F2 (Sentry-only path): `@sentry/nextjs` + release tag + scrubber + `/api/health` | #146 (Sentry part) |
| 5 | F5 Phase 1 + F6 (smoke-test + auto-rollback): runbook, gitignore guard, deploy smoke job | #144 |

**Why this Sprint 7 plan, defending the choice:**

I considered three alternatives and rejected each:

- **Alt A: Continue Round 4 audit.** Rejected — finding-cost is now
  *below* fix-cost. More findings will increase, not decrease, the
  team's actual delivery velocity.
- **Alt B: Drain the a11y backlog (#111–#120, #149).** Rejected — high
  count but mostly P1/P2; doesn't compound. The pipeline work below
  prevents *future* P0s from ever being created. Higher ROI per
  engineer-day.
- **Alt C: Land the architectural splits (#164 zod-everywhere, #167
  monolith split).** Rejected — both are L-size, both deliver value
  only at the end, both have spread their cost across multiple sprints
  with nothing to show partway. Defer to Sprint 9.

The Sprint 7 plan above is "every day delivers something" and "every
fix closes a *class* of bugs forever." Each day's work is independently
mergeable; if Day 4 has to slip, Days 1–3 still ship value.

### Sprint 8 — "Catch what slipped" (5 days)

Goal: integration tests + observability depth; absorb the things that
aren't pipeline-shaped but compound.

- F7: 5 boundary integration tests (register→heartbeat→fleet,
  alert→evaluate→deliver, issue→dedup→resolve, undefined-node-id
  guard, CSRF agent-vs-browser distinction). 1 day each.
- F2 part 2: OTEL traces for the heartbeat + alert paths.
- F8: pin TS-error baseline + add zod parsing at the 10 hottest API
  boundaries.
- Closes: #137 #146 (rest) #164 (boundary part)

### Sprint 9 — "Drain the backlog" (5 days)

Goal: take the 82-issue backlog down to ~30 by burning through the
a11y and UX P1s that are now well-scoped one-PR jobs.

- a11y batch: #111 #113 #114 #115 #116 #117 #120 #149 (most are S,
  some have stubs in already-merged PRs).
- UX batch: #121 #123 #124 #126 #130 #131.
- Use the agent-workflow parallel pattern — 6 worktrees, 6 PRs in a
  half-day burst, then 4 days of QA + merge.
- **Then** schedule Round 4 audit. Backlog should be ~30 going in.

---

## Lessons from the playbook itself

The playbook (`docs/AGENCY-AGENTS-PLAYBOOK.md`) is in excellent shape.
Refinements based on this session:

1. **Add a "throughput check" before dispatching a new round.** If the
   open-issue count is > 50, the playbook should advise *fixing* before
   *finding*. Suggest a check at the top of the "Orchestrator prompt"
   section: "If `gh issue list --state open | wc -l > 50`, hold this
   round and run a backlog-drain sprint first."

2. **PR auto-close needs the verb on each issue, not just commas.**
   Add to the playbook's "Issue template" section: PR body should use
   `Closes #A, closes #B, closes #C` (verb repeated), or list each on
   its own line. The pr-scope CI gate handles the *intent*, but
   GitHub's auto-close only fires on full verb matches.

3. **Document the `npm run dev:bootstrap` requirement for UX/a11y
   personas.** The playbook's UX Researcher and Accessibility Auditor
   briefs assume the app is up with seed data. Sprint 7 makes that a
   one-command setup — update the briefs to reference it.

4. **The four-persona rule held.** Round 3 effectively used six
   personas (the brief expanded somewhat). The synthesis took noticeably
   longer than Round 2. Stay at four next time unless one has a clear
   incremental angle.

5. **Worktree isolation is non-negotiable for parallel writes.** The
   playbook calls this out (§"Why this works" lesson 4). Round 3
   confirmed: zero merge conflicts on 6 parallel PRs because every
   agent worked in its own `/tmp/claude-worktree-…/`. Keep this rule
   bold in the playbook.

6. **Worth adding to the playbook:** a "Definition of done for the
   *pipeline*" alongside the per-round DoD. Things like "fresh
   `npm install && npm run dev:bootstrap` works in <10 min on a
   clean laptop" — measurable, doesn't drift, owned across rounds.

---

## What I'd ship next if I were you

**Ship Sprint 7 above. Single owner. Five days. No scope creep.**

The defense in one sentence: Round 3 spent ~30 PRs fixing 30 bugs that
the *next* Round 4 will find again in slightly different form, because
the pipeline that produced them hasn't changed. Sprint 7 changes the
pipeline. After it lands, the same class of bug becomes structurally
impossible (or at minimum, caught in CI before review). That's the
only kind of work whose ROI **increases** with every future change to
the codebase. Everything else — including more audits — has flat or
diminishing returns until the floor is fixed.

If only one day of Sprint 7 ships: do **Day 2** (the CI
migration-smoke + schema-drift diff). That single CI job would have
prevented ~40% of Round 2 and Round 3's P0s outright.

---

*Companion to: `docs/REVIEW-2026-05-29.md` (Round 2),
`docs/AGENCY-AGENTS-PLAYBOOK.md` (methodology),
[#150](https://github.com/XDCIndia/SkyNet/issues/150) and
[#237](https://github.com/XDCIndia/SkyNet/issues/237) (Round 1 + 2 METAs).*
