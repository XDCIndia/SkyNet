# 03 — Architecture Decision Records

Each ADR captures a non-trivial choice made in (or because of) the strategy
hardening pass. Format: context → decision → consequences → status.

---

## ADR-001 — Single canonical migrations directory under version-control tooling

**Context.** Migrations exist in two places: `dashboard/migrations/` (mounted
into Postgres `docker-entrypoint-initdb.d`) and `dashboard/lib/db/migrations/`
(run by `scripts/migrate.js`). The split caused multiple silent schema
drifts in this session — `skynet.alerts`, `skynet.issues`, `agent_key` and
12 other columns were queried but never migrated.

**Decision.** `dashboard/lib/db/migrations/` becomes the only path. The
docker-entrypoint mount is removed. Migrations run via `npm run db:migrate`
on container start (an init container in k8s, a one-shot step on bare
docker-compose) and **fail fast** on drift detected via
`pg_dump --schema-only` diff.

**Consequences.**
- Local dev cannot rely on Postgres auto-running SQL on first boot. Must run
  `npm run db:migrate` explicitly. Documented in README.
- CI can validate every PR against a freshly migrated DB.
- Rollback story: `migrations/rollback/` retains `.down.sql` for emergencies.

**Status.** Tracked in #136. Partial work landed in PR #151 (file renames
+ moved `.down.sql` to `rollback/`).

---

## ADR-002 — Auth fail-secure by default

**Context.** `lib/auth.ts:37-40` returns `{valid: true, permissions: ['*']}`
when `API_KEYS` is empty. This is fail-open — anyone who deploys without
setting the env var has no auth. The intent was "frictionless dev mode," but
the same code path runs in prod.

**Decision.** Auth fails closed. If `API_KEYS` is unset:
- Log a CRIT line at startup with the exact mitigation.
- All authenticated routes return 503 with a clear "auth not configured"
  message.

For dev convenience, we accept an explicit `ENABLE_AUTH=false` env var which
must be set deliberately. We do NOT infer disable from "no keys."

**Consequences.**
- Existing deployments that relied on fail-open will break on upgrade. A
  release note must call this out.
- Test scaffolding (`lib/test-utils.ts:50`) uses `Bearer test_master_key_12345`
  — tests must run with `API_KEYS=test_master_key_12345` set, or with
  `ENABLE_AUTH=false`.

**Status.** Filed as part of the P0 issue batch (S-01).

---

## ADR-003 — No fallback for `JWT_SECRET`

**Context.** `ws-server.ts:10` falls back to `'dev-secret-change-in-production'`.
Anyone reading source can forge tokens against any deployment that didn't
set `JWT_SECRET`.

**Decision.** No literal fallback. The chain becomes:
```ts
const JWT_SECRET = process.env.JWT_SECRET || process.env.API_KEYS?.split(',')[0];
if (!JWT_SECRET) { console.error('JWT_SECRET or API_KEYS required'); process.exit(1); }
```

**Consequences.** Cold-deploys fail immediately if env is misconfigured —
preferred over silent compromise.

**Status.** Filed as P0 (S-02).

---

## ADR-004 — SSRF defence is a library, not per-route

**Context.** Every route that does `fetch(node.rpc_url)` is a potential SSRF
vector. Inline checks in each route are fragile (one new route forgets).

**Decision.** New `dashboard/lib/url-validate.ts` exports `assertSafeOutboundUrl(url)`
that blocks: private IPv4 / IPv6 ranges (RFC 1918, RFC 4193, link-local
169.254/16, loopback 127.0.0.0/8, ::1, fe80::/10, 0.0.0.0), and non-http(s)
schemes. **Every outbound fetch helper imports this — including the shared
`SKYNET_JSON_HEADERS` consumers.** Plus zod refinement at registration so
malicious URLs never enter the DB in the first place.

**Consequences.** Defence in depth — DB-level filter + per-call assertion.
Tests must allow loopback for the test runner (`ALLOW_LOOPBACK_OUTBOUND=true`
env hatch, only honoured in `NODE_ENV !== 'production'`).

**Status.** Filed as P0 (S-03).

---

## ADR-005 — `execFile`, never `execSync` with templates

**Context.** `app/api/v1/incidents/github/route.ts` uses `execSync` with
shell-string concatenation of incident metadata that could be attacker-controlled.

**Decision.** Forbid `execSync` and `exec` in route handlers. Use `execFile`
with arg-array form (no shell interpolation). Add an ESLint rule to fail PRs
that introduce `execSync` / `exec` with template literals.

**Status.** Filed as P0 (S-04).

---

## ADR-006 — Rate limiting moves to Redis

**Context.** Current limiter is `Map<string, Entry>` in process memory
(`lib/rate-limiter.ts:57`). Multi-instance bypass.

**Decision.** Use Redis `INCR` + `EXPIRE` via the already-installed `ioredis`.
Graceful fallback to in-memory only if Redis is unreachable AND the env
explicitly opts in (`ALLOW_LOCAL_RATE_LIMIT=true`).

**Consequences.** Requires Redis on every deploy. We already require it for
the cache layer, so this is alignment, not new infra.

**Status.** Filed as P1 (S-08).

---

## ADR-007 — Health check tests writes, not reads

**Context.** `/api/v1/health` currently returns 200 if `SELECT 1` succeeds.
The DB can be read-mounted (e.g. failover replica, disk full preventing
writes) and the health endpoint reports happy. Pod stays in service.

**Decision.** Health check INSERTs a row into `skynet.health_check_pulse`
(new table), then DELETEs old rows. Returns 503 if the write fails.

**Consequences.** Adds a write per health check. Use a short cache (5 s) on
the health endpoint to bound write rate.

**Status.** Filed as P0 (D-02).
