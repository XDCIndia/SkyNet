# Integration tier (#884)

`npm run test:integration` runs real SQL against a real, disposable Postgres
database — a separate tier from the default `npm test` (4687 tests as of
this writing), which mocks `@/lib/db`/`pg` entirely (see `lib/test-utils.ts`)
and never touches a socket.

## Why this exists

123 of 433 test files mock the database. A mocked `query()` proves the code
under test *called* `query()` with some string that looks like SQL — never
that the SQL is valid, that the table it names exists, or that a constraint
the schema declares (`NOT NULL`, `CHECK`, uniqueness) is actually satisfied.
`#812` is the canonical example: `auditLog()` was wired into six privileged
paths while `skynet.audit_log` did not exist. The mocked test for it still
passes today (see `__tests__/services/audit-log.test.ts`) — it always will,
by construction. Only a real database can catch this class of bug.

## Design

1. **Postgres**: reuses the `skynet-postgres` `postgres:16-alpine` container
   that's already running in this environment (same one that hosts the
   live, 12.6M-row `skynet` database), rather than provisioning a new
   testcontainer. Rationale in `setup/pg-admin.ts`'s header comment — in
   short: zero extra infra, same Postgres major version as production, and
   isolation comes from disposable *database* names
   (`skynet_itest_<pid>_<ts>_<rand>`), not from container separation.
   `setup/pg-admin.ts`'s `assertDisposable()` refuses to create or drop
   anything whose name doesn't start with `skynet_itest_` — the live
   `skynet` database can never be named by this tier. If this environment
   doesn't have `skynet-postgres`, point `ITEST_PG_HOST`/`ITEST_PG_PORT`/
   `ITEST_PG_USER`/`ITEST_PG_PASSWORD` at any Postgres 14+ instance (a
   throwaway `postgres:16-alpine` container works identically).
2. **Schema**: `setup/global-setup.ts` creates one disposable database and
   applies every migration from 001 to head using the REAL runner
   (`lib/db/migrate.ts`, invoked exactly as `npm run db:migrate` does, via
   `setup/run-migrations.ts`). A broken, colliding, or missing migration
   fails the whole tier here, before a single assertion runs.
3. **Config**: `vitest.integration.config.ts` is a separate vitest project
   (`__tests__/integration/**/*.integration.test.ts` only), never picked up
   by the default `vitest.config.ts` (which explicitly excludes
   `__tests__/integration/**`) or by `npm test`.
4. **Env wiring**: `setup/env-setup.ts` (this tier's `setupFiles`) sets
   `DATABASE_URL`/`DB_SCHEMA`/`API_KEYS` from the database `global-setup.ts`
   created, via vitest's `provide()`/`inject()` context
   (`setup/provided-context.d.ts`), BEFORE any test file's own imports
   evaluate `@/lib/env`. Unlike `lib/test-utils.ts` (the unit tier's
   setupFile), this file does not mock anything — `@/lib/db`, `pg`, and
   every route/service module stay 100% real.

## What's covered

- `audit-log.integration.test.ts` — `auditLog()`/`getAuditLog()`/
  `auditLogTx()` against the real, head-migrated schema: a written row
  actually lands, JSONB round-trips through Postgres's real codec, a
  transactional write commits atomically with its caller's mutation.
- `heartbeat.integration.test.ts` — `POST /api/v1/nodes/[id]/heartbeat`'s
  real `node_metrics` INSERT (26 named columns) against the real schema, the
  `#837` peer-snapshot NOT NULL class (an agent that omits `enode` must
  still land a row via the app's synthetic-enode fallback), and the
  auto-create-by-name branch's `nodes.host`/`nodes.role` NOT NULL columns
  (`#904` — fixed; see "Fixed: #904" below).
- `health-score-contract.integration.test.ts` — `GET
  /api/v1/consensus/health-score` and `GET /api/v1/consensus/war-room`
  against a genuinely empty (but fully migrated) schema: every unmeasured
  component must report `null`/`measured: false`, `overallScore` must stay
  `null`, `status` must be `'unknown'` — never a fabricated score computed
  off zero rows (`#850`, `#882`). `war-room`'s own contract for "no data
  yet" is a `404` + explicit message, which this test also pins.
- `route-smoke.integration.test.ts` — a curated set of GET routes (not
  literally every `app/api/**/route.ts` — see "What's NOT covered") run
  against the empty, real schema and asserted non-500.
- `regressions/issue-812-audit-log.integration.test.ts` — the direct
  side-by-side proof: on its own dedicated disposable database, migrates
  only to 224 (no `audit_log` table), runs the exact INSERT
  `services/audit-log.ts` executes, and shows it throws a real Postgres
  error — then applies migration 225 and shows the identical statement
  succeed. A `vi.fn()` mock configured the same way `__tests__/services/
  audit-log.test.ts` configures it is run side-by-side in the same file and
  never fails, regardless of migration state — that contrast is the file's
  entire point.

## What's NOT covered (and how to extend)

- **Not every `app/api/**/route.ts` GET.** There are hundreds; many need RPC
  calls to live blockchain nodes, GitHub/DefiLlama network access, or
  multi-step auth/session flows unrelated to the DB-schema question this
  tier answers. `route-smoke.integration.test.ts`'s `ROUTES` array is a
  small, deliberately curated set — add an entry (import the handler, push
  a `{ name, path, call }` object) to extend it. Prioritize routes that read
  tables with a history of absent-data incidents (see `services/
  consensus-war-room.ts`, `lib/measured-contract.ts` consumers).
- **The 123 mocked unit test files are not converted.** Out of scope by the
  issue's own framing ("do not attempt to convert the 123 mocked files").
  This tier is additive.
- **No seeded-fixture tier for non-empty-state assertions beyond what's
  above.** e.g. alert-engine evaluation against a populated node_metrics
  history, or ethstats upsert idempotency under concurrent writers. Follow
  the same pattern: either share the global database (if your assertions
  scope to a uniquely-named row/node, safe regardless of what else has
  written to the DB) or spin up your own dedicated database in a file-local
  `beforeAll`/`afterAll` using `setup/pg-admin.ts` + `setup/
  run-migrations.ts` (see the `#812` regression file for the pattern) if you
  need a specific migration state or a guaranteed-empty table some other
  file also writes to.
- **CI wiring.** This branch cannot touch `.github/workflows/` (push-token
  restriction — same precedent as `secret-scanning.patch` /
  `migration-id-gate.patch` at the repo root). See
  `integration-and-e2e-ci.patch` for a new `integration-tests` CI job (no
  Postgres *service* container needed — the job spins up its own via the
  same `docker run postgres:16-alpine` pattern, or the existing
  `migration-smoke` job's `services:` block, either works).

### Fixed: `#904` — `#837`'s NOT NULL class also affected `nodes.host`/`nodes.role`

While writing `heartbeat.integration.test.ts`, running the real
auto-create-by-name branch of `POST /api/v1/nodes/[id]/heartbeat`
(`app/api/v1/nodes/[id]/heartbeat/route.ts`) against a real schema surfaced a
genuine, reproducible bug: its `INSERT INTO skynet.nodes (name, network,
chain_id, status, is_active, last_seen, client_type) ...` omitted `host` and
`role`, both `NOT NULL` with no default (migration 001; `role` also has a
`CHECK` constraint). Every heartbeat for a name-based `nodeId` with no
pre-existing row 500'd with a real "null value in column host... violates
not-null constraint" — caught by the route's outer `catch` and returned as a
500, invisible to any mocked unit test. The sibling bulk route
(`app/api/v1/nodes/heartbeat/route.ts`, ~line 297) already got this right
(`host=''`, `role='fullnode'` in its own auto-create INSERT).

It was originally pinned via `test.fails` (inverted — passed because the bug
reproduced; the pin was designed to flip to a hard failure, the intended
signal to remove it, the moment someone fixed the route). Filed as `#904`
and fixed by supplying the same `host=''`/`role='fullnode'` convention on
this route's auto-create INSERT. The pin is removed;
`heartbeat.integration.test.ts`'s last test now runs as a normal assertion
that the auto-created row satisfies both NOT NULL columns.

## Safety

- Every database this tier creates is named `skynet_itest_<pid>_<ts>_<rand>`
  and is created/dropped by the tests themselves (`global-setup.ts`'s
  teardown, and the `#812` regression file's own `afterAll`).
  `setup/pg-admin.ts`'s `assertDisposable()` throws on any other name.
- Nothing in this tier ever issues DDL/DML with a hardcoded `skynet`
  database name, and no test connects to the `postgres`/`template0`/
  `template1` maintenance databases except `pg-admin.ts`'s admin pool, which
  only ever runs `CREATE DATABASE`/`DROP DATABASE`/`pg_terminate_backend`.
