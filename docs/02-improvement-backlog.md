# 02 — Improvement Backlog

Sequenced. Each row points to a tracked issue. Sort: P0 → P1 → P2. Within a
priority, hardest-to-rollback first.

## P0 — ship now, before next promo to main

| # | Issue | What lands | Rollback |
|---|---|---|---|
| 1 | S-01 | `lib/auth.ts` fail-secure: never return `{valid:true}` when `API_KEYS` is empty. Log a CRIT line and reject. | Revert single file; auth keeps working only if `API_KEYS` is set. |
| 2 | S-02 | `ws-server.ts` JWT_SECRET — remove literal fallback; fail to start if neither `JWT_SECRET` nor `API_KEYS` is set. | Same. |
| 3 | S-04 | `incidents/github/route.ts` — swap `execSync` → `execFile` array-form. | Same; functionally equivalent, no behaviour change for sanitized inputs. |
| 4 | S-03 | New `lib/url-validate.ts` blocking private/loopback/link-local/file-scheme; plug into register + every per-node `fetch(rpcUrl)`. | Allow-list-by-flag the previous unblocked URLs. |
| 5 | C-01 | Register route — `INSERT ... ON CONFLICT (name) DO UPDATE`. | Revert. |
| 6 | C-02 | Heartbeat route — wrap the 5 INSERTs in `withTransaction`. | Revert. |
| 7 | O-01 | Remove `.env` from git; add CI gate blocking PRs that touch `*.env` outside `.env.example`. Document rotation in `docs/SECRETS_ROTATION.md`. | Tracked in #147. |
| 8 | O-02 | Migration single-source-of-truth (see #136). | Reapply old layout from rollback dir. |
| 9 | C-03 | bulk-delete — single `DELETE ... WHERE node_id IN (...)` per table. | Revert. |
| 10 | C-04 | WS `client.send(..., err => err && client.close())` to drop slow clients; cap `WS_MAX_CLIENTS`. | Revert. |
| 11 | D-02 | `/api/health` — fail unless an actual write to a sentinel table succeeds. | Revert. |
| 12 | D-01 | Migration 091 — add CHECK constraints on alerts/issues enums. | Drop constraints. |

## P1 — within the next 30 days

| # | Issue | What lands |
|---|---|---|
| 13 | S-05 | IDOR — bind every per-node API key to a single `node_id`; route handlers compare. |
| 14 | S-06 | Heartbeat replay — accept only if `body.timestamp` is within ±60 s of server clock, and strictly greater than the previous accepted heartbeat. |
| 15 | S-07 | Hash API keys at rest (bcrypt or `crypt(text, key_hash)` in pg). Plaintext keys are leaked the moment the DB is. |
| 16 | S-08 | Move rate limiter to Redis (`ioredis` is already a dep). |
| 17 | C-05 | Convert `nodeStatusCache` / `nodeBlockCache` to `lru-cache` with max + TTL. |
| 18 | C-06 | Idempotency-key middleware backed by Redis. |
| 19 | C-07 | Batch alerts insertion in `alerts/evaluate`. |
| 20 | D-03 | Circuit breakers on outbound RPC / Telegram / SMTP. |
| 21 | D-04 | Wire `auditLog()` into ack / ban / node-delete / role-change. |
| 22 | O-03 | CODEOWNERS, branch protection on `main` (require checks, 1 review). |
| 23 | O-04 | `.github/dependabot.yml` for npm + docker. |
| 24 | O-05 | Sentry + minimal OpenTelemetry (HTTP + pg). |
| 25 | O-06 | Test `backup-restore.sh` in CI; document RTO/RPO in `docs/BACKUP_STRATEGY.md`. |

## P2 — polish

S-10..S-13, C-08..C-12, D-05..D-09, plus the original campaign issues
#119, #127, #135, #138, #144.

## Dependency graph (selected)

- **S-04 (command injection)** independent.
- **S-01 + S-02** can land in one PR — both are auth surface.
- **S-03** depends on the new `lib/url-validate.ts` helper (lands first).
- **C-01 + C-02 + C-03** all DB-only — can ship as one migration-free PR.
- **S-08 (distributed rate limit)** requires wiring Redis first (currently
  `ioredis` is in deps but unused).
- **O-05 (Sentry + OTel)** requires `SENTRY_DSN` documented in `.env.example`
  before merge.
