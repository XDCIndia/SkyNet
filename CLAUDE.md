# CLAUDE.md — XDC SkyNet

Mission Control for XDC Network: a dashboard + REST API platform for monitoring XDC nodes
(fleet management, diagnostics, network intelligence, incident detection).

This file is the durable handoff between a **planning session** (Opus) and an
**implementing session** (Sonnet/Haiku). Read it fully before touching code.

---

## Where the code lives

Everything runs from **`dashboard/`** — it is the app root. `cd dashboard` before any npm command.

| Path | What it is |
|---|---|
| `dashboard/app/` | Next.js App Router — pages (`*/page.tsx`) and API routes (`api/**/route.ts`) |
| `dashboard/app/api/v1/` | **Versioned public API** — zod-validated, has tests, this is the contract surface |
| `dashboard/app/api/` (unversioned) | Internal/legacy routes (`collector`, `nodes`, `peers`) — treat as internal |
| `dashboard/lib/` | Shared libs: `db/`, `auth.ts`, `cache.ts`, `redis.ts`, `validation.ts`, `types.ts`, `errors.ts`, `rate-limiter.ts` |
| `dashboard/services/` | Long-running/background logic: `health-checker`, `scoring-engine`, `node-doctor`, `node-discovery`, `unified-telemetry`, `background-jobs` |
| `dashboard/components/` | Shared React components |
| `dashboard/migrations/` | SQL migrations (`NNN_description.sql`), applied via `npm run db:migrate` |
| `dashboard/__tests__/` | vitest tests, mirrors `app/`/`lib/` layout |

Other top-level dirs (`ml/`, `mobile/`, `agents/`, `scripts/`, `monitoring/`) are satellites — most work happens in `dashboard/`.

## Stack

Next.js (App Router) · TypeScript · PostgreSQL (`pg`) · Redis (`ioredis`) · socket.io / `ws` ·
zod (validation) · vitest (tests) · Tailwind · amCharts/echarts · Node ≥18 · **npm** (use `package-lock.json`, not yarn/pnpm).

---

## Gates — every change must pass these before it's "done"

Run from `dashboard/`:

```bash
npm run type-check   # tsc --noEmit   — the primary correctness gate
npm run lint         # next lint
npm test             # vitest
```

CI (`.github/workflows/ci.yml`) runs all three on PRs to `main`, with real Postgres 16 + Redis 7 services.
A change is not complete until type-check + lint + the relevant test pass locally. **Name the test that proves your change** — if none exists, write it.

---

## Hard-won conventions (these were paid for in commit churn — do not relearn them)

### 1. Null-safety at the parse boundary, not the call site
Node data arrives from RPC / heartbeat / scraper layers where **every field can be null or undefined**.
A run of `fix: add optional chaining to ... toUpperCase` commits came from patching call sites one at a time.

- **Do:** validate/normalize external data once, at the ingestion boundary (the API route or collector/service that receives it), with a **zod schema** that supplies defaults. Downstream code then trusts the shape.
- **Don't:** sprinkle `?.` defensively at every `.toUpperCase()` / `.slice()` call to chase a runtime crash.
- API routes under `app/api/v1/**` already use zod — follow that pattern for any new ingestion path.

### 2. No dynamic imports / fs for static data in API routes
Next.js bundles API routes; dynamic `import()`, `fs.readFileSync`, and `require()` of JSON inside routes
caused a run of TDZ / "Cannot access X before initialization" errors.

- **Do:** statically `import data from './data.json'` (or a typed module) at the top of the file.
- **Don't:** reach for `fs`, dynamic `import()`, or in-function `require()` to load static assets in a route. If you think you need to, that's a planning question — flag it.

### 3. Validate inputs with zod in every public route
`app/api/v1/**` routes parse request bodies/params with zod and return typed errors via `lib/errors.ts`.
New public endpoints must do the same. This is the contract.

---

## Working model: plan with Opus, implement with Sonnet/Haiku

- **Opus (planner)** owns decisions: root-cause analysis, schema/data-model changes, API contracts, migration ordering, and breaking issues into per-file tasks. Output goes in a plan file (see `.claude/plan-template.md`).
- **Sonnet/Haiku (implementer)** execute a written plan against the contract and the gates above. If the plan leaves a contract undefined, **stop and ask** rather than inventing one — drift here is a planning miss.

## Commit & PR conventions

- **One issue → one task → one PR.** Avoid mega-commits like `feat: implement issues #1,#2,...#75` — they're unreviewable and untraceable. Split them.
- Commit subject: `type(#issue): summary` — e.g. `feat(#109): add sync start time to node details`. Types: `feat`, `fix`, `chore`, `docs`, `refactor`, `test`.
- A `fix:` commit should state the **root cause**, not the symptom. If you can't, you haven't found it yet.
- Keep the diff scoped to the task. Out-of-scope cleanups go in their own PR.
