# 00 — Codebase Reality Map

**Method.** Five parallel audit agents, all claims grounded in file:line.
Two security claims hand-verified after the audit. The remainder are accepted
as honest reports from the audit agents but should be re-verified before any
specific fix lands.

**What this document is.** What the code actually does — not what the README
claims. **What this document is not.** A complete inventory; ~20K lines were
scanned, not all 50k+.

## 1. Processes (5 declared, 3 actually run)

| Process | Entry | Port | Supervisor | Status |
|---|---|---|---|---|
| Next.js dashboard | `dashboard/app/` | 3005 | PM2 (`ecosystem.config.js:9-30`) | Deployed |
| WebSocket server | `dashboard/ws-server.ts` | 3006 | PM2 (`ecosystem.config.js:33-41`) | Deployed |
| Go heartbeat agent | `agent/main.go` | — | None | **Not deployed** |
| Python anomaly detector | `ml/anomaly_detector.py` | — | None | **Not invoked** |
| React Native mobile app | `mobile/` (Expo 50) | — | — | UI-only, no backend integration |
| Background jobs | `dashboard/services/background-jobs.ts` | — | In-process `setInterval` | In-process; **no supervision** |

**Risk:** Background jobs use `setInterval` with `.catch(() => {})` — silent
failures (`services/background-jobs.ts:225, 238`). Job dies → no alerts.

**Risk:** `node-cron` is in `package.json:32` but never imported anywhere.
Dead dependency. So is `socket.io`, `ioredis`.

## 2. HTTP surface (~102 routes)

- Public, unauthenticated, write-capable: `POST /api/v1/nodes/register`,
  `POST /api/v1/nodes/heartbeat`
- Auth via `API_KEYS` env (master) or `skynet.api_keys` table (per-node).
- **Fail-open** if `API_KEYS` is unset: `lib/auth.ts:37-40` returns
  `{ valid: true, permissions: ['*'] }`. **VERIFIED.** Critical.
- Zod schemas on ~166 of 200 route files; the rest trust `request.json()`.
- Rate limiting in-memory only (`lib/rate-limiter.ts:57`) — **bypassed in
  cluster** (any horizontal scale).
- Transactions: `withTransaction` used in 1 route (`register`); heartbeat does
  5 sequential INSERTs without a transaction.

## 3. WebSocket protocol (`ws-server.ts`)

- `JWT_SECRET = process.env.JWT_SECRET || process.env.API_KEYS?.split(',')[0] || 'dev-secret-change-in-production'`
  (`ws-server.ts:10`). **VERIFIED.** Anyone who reads the source can forge
  tokens if env is misconfigured.
- `WS_AUTH_REQUIRED` defaults to `true` (`ws-server.ts:11`).
- Broadcast every 10 s (`ws-server.ts:333-335`). **No backpressure** —
  `client.send(messageStr)` fire-and-forget (`ws-server.ts:147`).
- Default subscriptions on connect: `['metrics', 'incidents', 'peers', 'health']`
  (`ws-server.ts:299`).

## 4. DB layer

- pg pool: max 20, min 5, statement timeout 30 s
  (`lib/db/resilient-client.ts:32-39`).
- All queries are parameterized — **no SQL injection via string concat**
  except `app/api/v1/nodes/[id]/errors/route.ts:50` which interpolates
  `${sinceMinutes}` into an `INTERVAL` clause (P1 — currently uses a hardcoded
  default, so latent rather than active).
- Migrations live in **two** directories: `dashboard/migrations/` (mounted in
  Postgres `docker-entrypoint-initdb.d`) and `dashboard/lib/db/migrations/`
  (run by `scripts/migrate.js`). Drift inevitable. Tracked: #136.
- Schema gaps that were fixed in this session via migration 090: `alerts`,
  `issues`, plus 27 missing columns on `nodes` and `node_metrics`.

## 5. Dependencies (21 runtime)

| Lib | Version | Concern |
|---|---|---|
| `next` | 14.2.35 | Up to date |
| `pg` | 8.18.0 | OK |
| `ws` | 8.19.0 | OK |
| `jsonwebtoken` | 9.0.3 | One minor behind 9.1.2. Algorithm confusion CVE in pre-9.x; current line is OK but stay current. |
| `nodemailer` | 8.0.1 | OK |
| `node-cron` | 4.2.1 | **Dead dep — never imported.** |
| `socket.io` | 4.8.3 | **Dead dep.** |
| `ioredis` | 5.9.3 | **Dead dep** (cache.ts has dual mem/redis paths but `getRedis()` is unwired in this version of the code). |
| `@amcharts/amcharts5` + geodata | 5.15 / 5.1 | **Dead deps.** ~200 KB gzip. Tracked: #138. |

## 6. Env vars (30 read; many undocumented)

`API_KEYS`, `JWT_SECRET`, `ADMIN_SECRET`, `RPC_URL`, `XDC_RPC_URL` (deprecated),
`PROMETHEUS_URL`, `DATABASE_URL`, `REDIS_URL`, `WS_PORT`, `WS_AUTH_REQUIRED`,
`WS_MAX_CLIENTS`, `ENABLE_AUTH`, `ENABLE_RATE_LIMIT`, `RATE_LIMIT_*` (×3),
`DB_POOL_*` (×4), `LOG_LEVEL`, `COLLECTOR_INTERVAL`, `HEALTH_INTERVAL`,
`ALERT_SYNC_STALL_MINUTES`, `SHUTDOWN_TIMEOUT`, `AGENT_INSTALL_URL`,
`DASHBOARD_URL`, `TELEGRAM_*` (×2), `SMTP_*` (×4), `SENTRY_DSN` (not present
yet), `READ_ONLY_MODE` (not present yet).

**Documented in `.env.example`:** ~12 of 30. **Required vs optional unclear.**

## 7. TODO / FIXME / HACK inventory

- 6 substantive TODOs found:
  - `app/api/v1/consensus/epoch-status/route.ts:201` — alert notification not implemented
  - `components/SocialCard.tsx:123` — placeholder image gen
  - `components/PeerMap.tsx:179, 186, 191` — three "connect to API" stubs
  - `components/TroubleshootPanel.tsx:387, 393` — execution API stubs
  - `agent/main.go:78` — metrics collection unimplemented

## 8. Silently-swallowed exceptions (11)

- `app/security/page.tsx:932, 933`
- `app/fleet/components/VersionDistribution.tsx:58`
- `app/fleet/components/NodeComparison.tsx:78`
- `lib/db/resilient-client.ts:236` (ROLLBACK swallowed)
- `services/health-checker.ts:231`
- `services/background-jobs.ts:225, 238`
- `lib/db/migrate.ts:157, 215` (ROLLBACK)
- `public/sw.js:64`

Tracked as a single issue: #TBD ("audit all swallowed exceptions").

## 9. Implicit assumptions baked in

- **Single instance.** Rate limit Map, circuit-breaker state, WS subscription
  map, in-memory caches — all per-process. Horizontal scale breaks these.
- **GENESIS_HASHES is canonical** (`heartbeat/route.ts:74-88`). Hardcoded.
- **Smart node name format** is `{client}-{version}-{type}-{ip}-{network}`
  (`nodes/register/route.ts:32-57`). Violations silently set `smartNameInfo`
  to null.
- **Block hash algorithm = keccak.** Not asserted anywhere.
- **`PEERS` map fits in memory.** No paging.
- **Heartbeat timestamp arrives within 60 s of server clock.** Not validated.
  (Replay attack window — see issue #TBD.)

## 10. Dead code

- 3 unused dependencies (above).
- 11 swallowed exceptions (above).
- `/api/v1/alerts/notify` referenced in `alerting.ts` exports but route file
  not found — `app/api/v1/alerts/notify/route.ts` may be stub or missing.

## 11. The two truths

1. **The app actually boots and works for the happy path.** This session
   verified 13/13 sampled endpoints returning 200 with real mainnet data.
2. **The app does not actually scale or harden.** Single-instance rate
   limiting, fail-open auth, WS without backpressure, no distributed cache,
   no circuit breaker on outbound RPC/Telegram/SMTP, no audit trail on
   mutations — these break at the first production-scale incident.

The campaign issues #111–#149 and the new issues filed in this Phase 3
(#152+) target the gap between (1) and (2).
