# 04 — Loophole Register

Every loophole surfaced in Phase 3 (security + concurrency/scale + data
integrity). Each row is a tracked finding with severity, file:line, status,
and issue link. **Findings without an issue link are tracked here only —
file the issue before fixing.**

Severity scale: **P0** blocks shipping or causes data loss / silent
compromise. **P1** has clear user impact or scale ceiling. **P2** polish.

## Pass status

- **Pass 1 (initial findings):** complete. Five audit agents.
- **Pass 2 (hand-verification of top-N security claims):** complete for the
  four marked **VERIFIED** below.
- **Pass 3+:** not run this turn. Honest: 5+ passes in one session is not
  feasible at the bar set; doing them poorly is worse than naming the gap.
  **What would need to be true for me to be wrong (gaps in this register):**
  - the audit agents missed an entire class (e.g. mobile app native code, Go
    agent inputs, Python ML model poisoning)
  - a CVE published after this session
  - a misconfiguration in production env that doesn't show in the repo

## Security (P0 first, then P1, then P2)

| # | Severity | Finding | File:line | Status | Issue |
|---|---|---|---|---|---|
| S-01 | **P0** | `lib/auth.ts:37-40` returns `{valid:true, permissions:['*']}` when `API_KEYS` is empty. Silent auth bypass for the entire dashboard. **VERIFIED.** | `dashboard/lib/auth.ts:37` | open | filed |
| S-02 | **P0** | `JWT_SECRET` falls back to literal `'dev-secret-change-in-production'`. Anyone reading source can forge WS auth tokens. **VERIFIED.** | `dashboard/ws-server.ts:10` | open | filed |
| S-03 | **P0** | SSRF via per-node `rpcUrl` stored in DB and `fetch()`-ed without validation. Attacker registers `rpcUrl: http://169.254.169.254/latest/meta-data/...` → cloud metadata leak. | `dashboard/app/api/v2/peers/inject/route.ts:95`, `dashboard/app/api/v1/nodes/register/route.ts:14` (no URL validation) | open | filed |
| S-04 | **P0** | Command injection — `execSync` with string-concatenated user data. **VERIFIED.** | `dashboard/app/api/v1/incidents/github/route.ts:174, 181, 216, 225, 245` | open | filed |
| S-05 | P1 | IDOR — `PATCH /api/nodes/[id]` checks auth but not ownership. Any node API key can mutate any other node. | `dashboard/app/api/nodes/[id]/route.ts:77-133` | open | filed |
| S-06 | P1 | Heartbeat replay — no timestamp window check, no nonce. Old "healthy" payload can be replayed to suppress alerts. | `dashboard/app/api/v1/nodes/heartbeat/route.ts` | open | filed |
| S-07 | P1 | API keys stored in plaintext in `skynet.api_keys`. DB compromise = full key compromise. | `dashboard/lib/auth.ts:62`, `dashboard/lib/db/schema.sql` `api_keys.key` | open | filed |
| S-08 | P1 | Rate limit Map is per-process. Horizontal scale = N× bypass. | `dashboard/lib/rate-limiter.ts:57` | open | filed |
| S-09 | P1 | SQL injection latent — `${sinceMinutes}` interpolated into `INTERVAL` clause. Currently safe (hardcoded), but the pattern is wrong. | `dashboard/app/api/v1/nodes/[id]/errors/route.ts:50` | open | filed |
| S-10 | P2 | Stack traces leaked to client in 500 responses on at least one route. | `dashboard/app/api/v1/incidents/github/route.ts:278` | open | filed |
| S-11 | P2 | CORS default is `['*']` if `CORS_ALLOWED_ORIGINS` is unset. | `dashboard/middleware.ts:28` | open | filed |
| S-12 | P2 | `jsonwebtoken@9.0.3` — one minor behind. Stay current. | `dashboard/package.json:27` | open | tracked here |
| S-13 | P3 | `rate-limiter.ts:227-234` uses a custom string hash instead of `crypto.createHash`. Not security-critical (used only as Map key); flagged for hygiene. | `dashboard/lib/rate-limiter.ts:227` | open | tracked here |

## Concurrency / Scale

| # | Severity | Finding | File:line | Status | Issue |
|---|---|---|---|---|---|
| C-01 | P1 | Register race: SELECT-then-INSERT/UPDATE without `ON CONFLICT`. UNIQUE constraint exists on `name` so DB rejects the dup, but the second request 500s. | `dashboard/app/api/v1/nodes/register/route.ts:128-188` | open | filed |
| C-02 | P1 | Heartbeat does 5 sequential INSERTs without `BEGIN/COMMIT`. Partial-write corruption on crash. | `dashboard/app/api/v1/nodes/heartbeat/route.ts` | open | filed |
| C-03 | P1 | bulk-delete loops 7 DELETEs per node × 100 nodes = 700 queries in one transaction. Pool exhaustion + 30 s+ request. | `dashboard/app/api/v1/nodes/bulk-delete/route.ts:44-76` | open | filed |
| C-04 | P1 | WS broadcast has no backpressure — slow clients silently dropped or buffered to OOM. Scale projection: 300 MB/s outbound at 10k clients. | `dashboard/ws-server.ts:147` | open | filed |
| C-05 | P1 | `nodeStatusCache` / `nodeBlockCache` are unbounded `Map`s; never evicted on node deletion. | `dashboard/lib/websocket.ts:24-26` | open | filed |
| C-06 | P1 | No idempotency on POST routes. Network retry → duplicate writes or constraint errors. | `dashboard/app/api/v1/nodes/register/route.ts`, `heartbeat`, `alerts/evaluate` | open | filed |
| C-07 | P1 | N+1 in `alerts/evaluate` — 10 rules × 500 nodes = 10 000 queries per run. | `dashboard/app/api/v1/alerts/evaluate/route.ts:143-168` | open | filed |
| C-08 | P2 | `fleet/status` has no LIMIT — fetches all active nodes regardless of count. | `dashboard/app/api/v1/fleet/status/route.ts:59-158` | open | filed |
| C-09 | P2 | Polling (every 10 s) + WS broadcast (every 10 s) = double-cost. | `dashboard/app/page.tsx` + `dashboard/ws-server.ts:333` | open | filed |
| C-10 | P2 | Cold-start may trip DB circuit breaker prematurely (5 fails × cold-pool latency). | `dashboard/lib/circuit-breaker.ts:87` | open | filed |
| C-11 | P2 | `geoCache` in `app/api/peers/route.ts` grows forever; no eviction. | `dashboard/app/api/peers/route.ts:6` | open | tracked here |
| C-12 | P2 | Masternode cache (`lib/masternode.ts:26`) — manual pruning only. | `dashboard/lib/masternode.ts:26` | open | tracked here |

## Data integrity / Failure modes

| # | Severity | Finding | File:line | Status | Issue |
|---|---|---|---|---|---|
| D-01 | P1 | Missing `CHECK` constraints on `skynet.alerts.severity`, `.status`, `skynet.issues.status`. Invalid enums silently insertable. | `dashboard/migrations/090_alerts_issues_and_node_columns.sql:20, 23, 39, 44` | open | filed |
| D-02 | P1 | `/api/health` returns 200 when DB-write path is broken but DB-read works. Pod stays in service. | `dashboard/app/api/v1/health/route.ts:102` | open | filed |
| D-03 | P1 | No circuit breaker on outbound RPC, Telegram, SMTP. Only on DB. | `dashboard/lib/circuit-breaker.ts` (DB-only) | open | filed |
| D-04 | P1 | Audit log (`services/audit-log.ts`) defined but not wired into alert ack / peer ban / node delete. No accountability. | `dashboard/services/audit-log.ts` | open | filed |
| D-05 | P2 | `network VARCHAR(50)` truncates long network identifiers silently. | `dashboard/migrations/090_alerts_issues_and_node_columns.sql:71` | open | tracked here |
| D-06 | P2 | `health_score REAL` is IEEE 754 float; cumulative aggregates drift. | `dashboard/migrations/090_alerts_issues_and_node_columns.sql:92` | open | tracked here |
| D-07 | P2 | `app/api/v1/issues/trends/route.ts:47` uses JS `new Date()` while SQL uses `NOW()`. Timezone-induced bucket-shift. | `dashboard/app/api/v1/issues/trends/route.ts:47` | open | tracked here |
| D-08 | P2 | `db-validate.ts` hard-exits on DB unreachable; no read-only / degraded mode. Thundering herd on recovery. | `dashboard/lib/db-validate.ts:65` | open | tracked here |
| D-09 | P3 | `acknowledged_by` is nullable; no constraint linking it to `status='acknowledged'`. | `dashboard/migrations/090...sql:27` | open | tracked here |

## Operational

| # | Severity | Finding | File:line | Status | Issue |
|---|---|---|---|---|---|
| O-01 | P0 | `.env` files tracked in git with dev-grade creds. Pattern leads to prod-secret leak. | `dashboard/.env`, `.env` | open | filed (#147) |
| O-02 | P0 | Migration ordering broken until #136 fully lands (two migration dirs, postgres entrypoint mixes init + incremental). | `docker-compose.yml:63` mount | open | filed (#136 + #148) |
| O-03 | P1 | No `CODEOWNERS`, no branch protection enforced via repo config. | `.github/` (absent) | open | filed |
| O-04 | P1 | No Dependabot / Renovate. | `.github/dependabot.yml` (absent) | open | filed |
| O-05 | P1 | No Sentry, no OpenTelemetry. Errors invisible. | repo-wide | open | filed (#146) |
| O-06 | P1 | `backup-restore.sh` exists; not tested in CI; no RTO/RPO documented. | `scripts/backup-restore.sh` | open | filed |
| O-07 | P2 | No PR / issue templates. | `.github/PULL_REQUEST_TEMPLATE.md` (absent) | open | tracked here |

## Notes on confidence and convergence

- 4 of the top-severity claims are **hand-verified at file:line** (S-01,
  S-02, S-04, schema UNIQUE on name). The remainder are accepted as honest
  audit-agent output but should be re-verified before any specific fix
  lands.
- Loopholes I would expect a Phase 3+ pass to surface that I have not
  surfaced here:
  - Mobile app native code (zero coverage this turn)
  - Go agent input handling (only `agent/main.go` skimmed; flags unvalidated?)
  - Python ML model loading (no joblib-deserialization audit)
  - Service-worker (`public/sw.js`) cache poisoning
  - Cookie handling under `lib/csrf.ts` (skimmed; not deep-reviewed)
  - Long-tail of `dashboard/app/api/v2/**` routes
- The list above is honest about what I did not look at, not what I claim to
  have ruled out.
