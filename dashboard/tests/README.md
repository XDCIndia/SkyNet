# Playwright e2e/a11y suite (#893)

Before this work, `tests/a11y.spec.ts` was the only Playwright spec covering
the whole UI (axe scans only, 8 routes, light theme only). This adds:

- `journeys.spec.ts` — load/structure journeys for the highest-traffic
  public pages named in #893: `/stats` (+ `?net=` deep-link survival),
  `/war-room`, `/masternodes` (list + detail), node detail.
- `regressions.spec.ts` — a regression pack encoding specific, previously-
  shipped July UX bugs so they can't silently return.
- `a11y.spec.ts` (extended, not replaced) — added `/stats` and `/war-room`
  to the existing route list; added a full second pass over the same routes
  in **dark theme**; added a keyboard-navigation smoke test.

## How to run

```bash
npx playwright install chromium       # first time only

# #999 Phase 0: one command, safe by construction — provisions a disposable
# database, builds the app, and runs it on the dedicated E2E port (3010,
# never the live 3005 dashboard) with RUN_BACKGROUND_JOBS=false.
npm run e2e                                    # everything
npm run e2e -- tests/a11y.spec.ts              # a11y.spec.ts only
npm run e2e -- tests/journeys.spec.ts
npm run e2e -- tests/regressions.spec.ts
```

Do **not** start the app yourself (`npm run build && npm start` / `npm run
dev`) and point `BASE_URL` at it — `playwright.config.ts`'s safety guard
(`tests/e2e-support/safety-guard.ts`, #999 Phase 0) hard-fails any run whose
resolved `baseURL` is port 3005 (the live production dashboard) or whose
`DATABASE_URL` isn't a disposable `skynet_itest_*` database. `npm run
test:e2e` / `test:e2e:a11y` still work directly, but only with your own
disposable `DATABASE_URL` already exported — `npm run e2e` provisions and
tears that down for you.

All three files were run against a real `npm run build && npm start`
locally while writing this (see the PR description for the exact pass/fail
counts); `journeys.spec.ts` and `regressions.spec.ts` are fully green.
`a11y.spec.ts` currently reproduces a **pre-existing** failure — see below,
this is not something this PR introduced.

## Design decisions, stated explicitly

- **No new DOM-testing stack.** The dashboard's vitest tier runs in `node`,
  not `jsdom` (see vitest.config.ts) — component *behavior* is tested via
  extracted pure helpers (`paginateNodes`, `getNextTheme`,
  `listIdentityChanged`, `nodeRowKey`), deliberately. This PR does not add
  jsdom/@testing-library to vitest to test components in isolation; instead
  it leans further into Playwright (a real browser) for anything that needs
  real DOM/CSS/interaction semantics. If a future PR wants
  component-in-isolation tests, adding jsdom is a real, explicit cost
  (slower unit runs, a second rendering model to keep consistent with
  Playwright's real-browser results) that should be its own decision, not a
  side effect of #893.
- **No new e2e infrastructure.** The existing `a11y-axe` CI job
  (`.github/workflows/ci.yml`) already builds the dashboard, starts it on
  `:3005` with a placeholder (non-functional) `DATABASE_URL`, and runs
  `npx playwright test tests/a11y.spec.ts`. Every spec in this directory is
  written to run against exactly that — no seeded database, no WS server.
  `journeys.spec.ts`/`regressions.spec.ts` are NOT wired into that CI job in
  this branch (can't touch `.github/workflows/` — see
  `integration-and-e2e-ci.patch` at the repo root for the one-line change
  that would add them to the existing job's `run` step).

## What's covered vs. what needs seeded data

Two of the four July bugs #893 names need **multiple rows of real,
distinguishable node data** to assert anything meaningful about — there is
no seeded database in the environment these specs run in today:

- `/stats` pagination surviving a WS telemetry tick (#872) — needs a live
  WS tick during the test plus enough rows to have a second page.
- The Network column showing per-row values, not one value repeated
  (#879-family) — needs nodes on more than one network to have more than
  one distinct value to tell apart in the first place.

Both are left as `test.fixme(...)` in `regressions.spec.ts` with a comment
stating exactly what they need, rather than an assertion that would pass
vacuously against an empty table — a spec that always passes because there
is nothing to check is worse than no spec, because it reads as coverage.
The other two named bugs (alerts "All clear" before first fetch, the theme
control's dark→light→system→dark cycle) are fully self-contained (one via
Playwright request interception, one via pure UI interaction) and run for
real.

## Pre-existing a11y finding (not introduced by this PR)

Running `tests/a11y.spec.ts` — **including the unmodified, pre-existing
version, verified independently** — against a real `npm run build && npm
start` with no working Postgres (i.e. exactly the `a11y-axe` CI job's own
conditions) fails on every route today:

- `color-contrast` (serious): several sidebar nav labels ("Network
  Dashboard", the collapsible group labels "// monitor"/"// respond",
  "Retrying automatically") render at ~2.5–3.6:1 contrast against the dark
  sidebar background, below the required 4.5:1.
- `select-name` (critical, `/issues` specifically): two `<select>` filter
  elements have no accessible name.

Both are in `components/**`, out of this branch's ownership (see the task's
scope split), and were reproduced with the **unmodified** `tests/a11y.spec.ts`
from `origin/main` before any change in this PR — this is not a regression
this work introduced. Flagging prominently because `a11y-axe` is a
**REQUIRED** CI gate; if this reproduces in the real CI runner the same way
it did locally, that gate is not currently green on `main` for reasons
unrelated to this PR. Recommend filing a follow-up issue and verifying
against the actual CI runner.
