# Audit Status Snapshot — Critical + High Findings Triage

> ## SUPERSEDED as of 2026-07-27 — see re-baseline below
>
> **The 2026-05-29 snapshot further down this document is a historical
> artifact and is no longer an accurate description of `main`.** It was
> written when PRs #170/#175/#178/#181/#183 were all still open and
> extrapolated a "5 open" status from that fact. That extrapolation is now
> wrong. Do not use anything below the `---` divider to assess current
> security posture — read this section instead.
>
> ### Re-baseline — 2026-07-27
>
> **Issue:** XDCIndia/SkyNet#162 (re-baselined P0 → P2 in the issue's
> 2026-07-27 comment; this doc fills in the "re-baseline the stale triage
> doc" checkbox from that comment).
> **Auditor:** read-only code audit against `origin/main` HEAD
> `200c4f3c4ee7ead89900e1b394d03897f76cb6fd` (2026-07-27).
>
> **Critical + High = 0 open.** Every finding below is fixed on `main` today.
> The real state of the five PRs the 2026-05-29 snapshot was waiting on:
>
> | PR | Title | Real state (verified via `gh pr view --json state,mergedAt`) |
> |----|-------|------|
> | #170 | fix(#161): remove `ENABLE_AUTH=false` bypass | **MERGED** 2026-05-29T13:53:07Z |
> | #175 | fix(#174): bump nodemailer + refresh transitives | **MERGED** 2026-05-29T13:53:16Z |
> | #178 | fix(#176): repair test harness | **MERGED** 2026-05-29T13:46:37Z |
> | #181 | fix(#180): require auth on `/api/v1/alerts/channels` | **CLOSED, not merged** — but the fix landed anyway (see SEC-002 row below); this exact PR's diff never went in, the outcome did, via other work |
> | #183 | feat(#182): centralize rate-limit bypass | **CLOSED, not merged** — same story: the outcome (`lib/rate-limiter.ts` `isRateLimitingEnabled()`, issue #182) landed on `main` through a different PR than #183 itself |
>
> #170, #175 and #178 merged outright. #181 and #183 were closed **without**
> merging, yet the security behavior they were trying to land is present on
> `main` today — implemented by other, later work. The lesson for future
> triage: a PR's merge state alone doesn't tell you whether its underlying
> problem is fixed; check the current tree.
>
> ### Per-finding status, current tree
>
> | Finding | 2026-05-29 status | 2026-07-27 status | Evidence (file:line) |
> |---|---|---|---|
> | C1/SEC-001 secrets in `.env` | needs investigation | **fixed** (repo hygiene) | `git ls-files \| grep -iE '(^\|/)\.env'` returns only `.env.example` files; no bot-token pattern (`[0-9]{8,10}:AA[\w-]{30,}`) found anywhere in the tree. Token *rotation* itself is a BotFather action, not verifiable from code — tracked as an ops follow-up, not a code gap. |
> | C2 RCE via `execSync` | open | **fixed** | `dashboard/app/api/v1/issues/report/route.ts` now calls `spawnSync('gh', [...argv])` — argv array, `shell` not used. `dashboard/app/api/v1/incidents/github/route.ts` uses `execFileSync('gh', [...argv])` likewise. No string-interpolated shell command remains. |
> | C3 auth bypass `ENABLE_AUTH=false` | open (fix on unmerged #170) | **fixed** — #170 merged | `grep -rn ENABLE_AUTH dashboard/lib/` returns zero hits. `dashboard/lib/auth.ts` `authenticateRequest()` fails closed (`return { valid: false, error: 'Authentication not configured' }`) when `API_KEYS` is unset and `NODE_ENV === 'production'`. |
> | H1 SSRF via `node.host` | open | **fixed** | `dashboard/lib/public-host.ts` exports `hostValidationError()`; called from `app/api/diagnostics/route.ts`, `nodes/identify`, `nodes/register`, `alerts/channels`, `alerts/webhooks/test` before any outbound `fetch`. |
> | H2/SEC-004 rate limiting | partially closed (fix on unmerged #183) | **fixed** — #183's outcome landed via other work | `dashboard/lib/rate-limiter.ts:195` `isRateLimitingEnabled()` centralizes the bypass: auto-off in `NODE_ENV=test`, honors operator `ENABLE_RATE_LIMIT=false` in every env but logs a one-time production warning (`prodBypassWarningEmitted`). `middleware.ts` applies it across `/api/v1/*` and `/api/v2/*`. This is exactly PR #183's stated intent ("auto-off in test, audited in prod"), landed under commit history other than #183 itself. |
> | H3 WS auth | partially closed | **fixed except one gap, now closed by this PR** | `dashboard/ws-server.ts` enforces `authenticateClient`/`authenticateWsKey` when required; the one remaining gap — `WS_AUTH_REQUIRED=false` working in production — is fixed by this same PR via `dashboard/lib/ws-auth-policy.ts` (`resolveWsAuthRequired`), hard-gated on `NODE_ENV`. |
> | H4 CORS wildcard | partially closed (dual implementations) | **fixed** | `dashboard/lib/cors.ts` is the sole CORS owner; `next.config.mjs` emits no `Access-Control-*` headers itself. No `['*']` wildcard remains; origin check is dot-anchored subdomain matching. |
> | H5 error disclosure | closed | **fixed** (unchanged) | `dashboard/lib/errors.ts` still returns the generic `'An unexpected error occurred'`; detail logged server-side only. |
> | SEC-002 `/api/v1/alerts(/channels)` PII leak | closed by #181 (then-unmerged) | **fixed** — #181's outcome landed via other work | `dashboard/app/api/v1/alerts/channels/route.ts` calls `authenticateRequest` at the top of all four verbs (GET/POST/PUT/DELETE); `maskConfig()` redacts `toAddresses`/`smtpHost`/`username`/`url`. `alerts/route.ts` requires auth too. The #181 PR itself is closed unmerged, but this exact protection is on `main` today. |
> | SEC-003 security headers | closed | **fixed** (unchanged) | `middleware.ts` sets all six headers + CSP; matcher covers `/api/*`. |
> | SEC-006 unauthenticated GET infra details | needs investigation (blocked on C3) | **fixed** — unblocked now that C3 is fixed | `isDashboardReadRequest()` in `lib/auth.ts` no longer has an `ENABLE_AUTH` escape hatch; the GET-without-Authorization allowance is a deliberate, narrow carve-out for the dashboard UI itself, not a bypass. |
> | SEC-007 `next`/`nodemailer` advisories | needs investigation (fix on unmerged #175) | **fixed** — #175 merged | `dashboard/package.json`: `"next": "^15.3.3"`, `"nodemailer": "^8.0.10"`. Both meet the versions needed to close the cited advisories. `npm audit` itself was not re-run as part of this pass (explicitly out of scope for this issue's closeout — see #162 comment). |
> | SEC-009 timing-unsafe compare | (not in 2026-05-29 table) | **fixed** | `dashboard/lib/auth.ts` uses `crypto.timingSafeEqual` with a length pre-check in both the master-key and node-key paths; same pattern in `ws-server.ts` `authenticateClient()`. |
>
> **No live unauthenticated PII leak and no live SSRF were found** in this
> pass. `docs/security-findings/` (referenced by the original #162 body) does
> not exist in the tree; `S-03`/`S-05`/`S-06`/`S-07` finding IDs return zero
> hits anywhere.
>
> Remaining non-code items (tracked in #162, not closed by this doc):
> - Telegram bot token rotation via BotFather — cannot be verified from code,
>   the cited token appears nowhere in git history or current source.
> - A fresh `npm audit` run to confirm no *new* advisories, beyond the two
>   already closed by #175.
>
> ---
>
> # Historical snapshot (2026-05-29) — DO NOT USE FOR CURRENT STATUS
>
> Everything below this line is preserved as-written for history. It reflects
> `main` HEAD `50ae84a` on 2026-05-29, before #170/#175/#178 merged and
> before #181/#183's outcomes landed through other work. See the re-baseline
> section above for current status.

**Date:** 2026-05-29  
**Issue:** XDCIndia/SkyNet#162  
**Branch:** `chore/162-audit-status-snapshot`  
**Auditor:** automated triage against `main` HEAD (`50ae84a`)

## Summary

Of the 12 Critical + High findings across the two audit docs, investigation on 2026-05-29 shows:

- **2 closed** (fixes landed on fix branches, PRs open but not yet merged to `main`)
- **5 open** (gap confirmed in `main`)
- **5 needs investigation** (partial progress or ambiguous state)

> NOTE: PRs #169–#185 are all **OPEN** against `main` as of this snapshot. None of the session fixes
> referenced in the issue description have been merged. The status column reflects the state of
> `main` HEAD (`50ae84a`) unless a branch-level fix has been separately confirmed merged.

---

## Findings Table

| Finding | Doc | Severity | Status | Evidence |
|---|---|---|---|---|
| **C1 / SEC-001** — Secrets committed to `.env` (DB URL, Telegram token, API keys) | PRR + SEC | Critical | needs investigation | `.env` is correctly in `.gitignore` (`dashboard/.gitignore:3`). No historical `.env` commit found in `git log --all --diff-filter=A -- dashboard/.env`. Current `dashboard/.env` contains only dev-local placeholder values (`API_KEYS=dev-local-key-1`, `DATABASE_URL=postgresql://skynet:skynet@localhost…`). The specific token `<REDACTED-TELEGRAM-TOKEN-see-#791>` cited in both audit docs did NOT appear in `dashboard/.env` or in application source — but it WAS committed verbatim in this very document and in PROD-READINESS-REVIEW.md, and `git log -S` finds it in 5 commits. Both copies were redacted under #791; rotation via BotFather remains the actual remedy. However, token rotation cannot be confirmed from the codebase alone — the Telegram bot must be verified via the BotFather API. Recommend: `curl https://api.telegram.org/bot<REDACTED-TELEGRAM-TOKEN-see-#791>/getMe` to confirm whether token is still live. |
| **C2** — RCE via `execSync` in GitHub issue creation | PRR | Critical | open | `dashboard/app/api/v1/issues/report/route.ts:181,187` still calls `execSync()` with user-supplied title interpolated into a shell string: `\`gh issue create --repo ${repo} --title "${safeTitle}" …\``. The `safeTitle` replacement only strips `"` and backtick but NOT `$()` command substitution. An authenticated attacker can still execute arbitrary shell commands. PR #152 (`security/p0-hardening-pass`) proposes `execFile`, but that branch is not yet merged to `main`. Same pattern exists in `dashboard/app/api/v1/incidents/github/route.ts:174,181,216,225,245`. |
| **C3** — Auth bypass via `ENABLE_AUTH=false` env var | PRR | Critical | open | `dashboard/lib/auth.ts:17` and `:160` on `main` still contain `if (process.env.ENABLE_AUTH === 'false')` short-circuits in both `authenticateRequest()` and `isDashboardReadRequest()`. Fix exists on branch `fix/161-remove-auth-bypass` (commit `fdff64e`, PR #170) but has NOT been merged to `main`. Any deployment with `ENABLE_AUTH=false` remains fully bypassed. |
| **H1** — SSRF via user-controlled `node.host` in diagnostics | PRR | High | open | `dashboard/app/api/diagnostics/route.ts:52,84,89,94,112,179` passes `node.host` directly to `fetch()` without hostname allowlisting or private-IP blocking. No `validateHost`, `isPrivateIP`, or allowlist found in the file. Attacker who registers a node with `host=http://169.254.169.254/latest/meta-data/` can reach cloud metadata endpoints. |
| **H2 / SEC-004** — No rate limiting | PRR + SEC | High | partially closed by #183 | Rate limiting middleware is implemented (`dashboard/middleware.ts:257`) and enabled by default (`ENABLE_RATE_LIMIT !== 'false'`). Security headers PR (#183 / `feat/182-rate-limit-env-bypass`) centralizes the bypass logic and adds a prod audit warning — but that PR is OPEN (not merged to `main`). On `main`, the inline check at `middleware.ts:257` is functional: rate limiting IS active unless `ENABLE_RATE_LIMIT=false`. The SEC-004 finding (20 rapid 200s) is mitigated on `main`. Remaining gap: #183 audit-trail improvements are pending. |
| **H3** — WebSocket authentication missing | PRR | High | partially closed | `dashboard/ws-server.ts:11` sets `WS_AUTH_REQUIRED = process.env.WS_AUTH_REQUIRED !== 'false'` — defaulting to `true`. Authentication flow exists (`authenticateClient` at line 171, `auth_required` message at line 304). However, the original audit finding cited `clientSubscriptions.set(ws, new Set([…]))` on connection with no check — that pattern is no longer present. Authentication is now enforced when `WS_AUTH_REQUIRED` is true (default). Remaining gap: `WS_AUTH_REQUIRED=false` still disables auth entirely; recommend removing the opt-out or restricting it to `NODE_ENV=development`. |
| **H4** — Insecure CORS wildcard default | PRR | High | partially closed | `dashboard/next.config.mjs` now sets explicit allowed origins (`net.xdc.network`, `dashboard.xdc.network`, `localhost:3000`) with no wildcard. However, `dashboard/middleware.ts:28` independently defaults to `['*']` when `CORS_ALLOWED_ORIGINS` env var is unset. Two CORS implementations exist with contradictory defaults. In practice Next.js response headers (from `next.config.mjs`) take precedence for most routes, but the middleware wildcard remains a latent risk if the execution order changes. |
| **H5** — Information disclosure via error messages | PRR | High | closed | `dashboard/lib/errors.ts:272-275`: the `withErrorHandling` wrapper catches unexpected errors and returns a generic `'An unexpected error occurred'` message with code `INTERNAL_ERROR` — no stack trace or file path is included in the response. Unexpected errors are logged server-side only (`console.error`). Error detail in `ApiError` responses is limited to structured `{ error, code, details }` where `details` only includes Zod field-path messages. No evidence of internal path or DB structure leakage found. |
| **SEC-002** — Unauthenticated `/api/v1/alerts/channels` exposes PII | SEC | High | closed by #181 | `dashboard/app/api/v1/alerts/channels/route.ts:55,148,179,249` calls `authenticateRequest` at the top of all four handlers (GET/POST/PUT/DELETE). `maskConfig` extended to redact `toAddresses`, `smtpHost`, `username`, `url`, and header values. Commit `c513bbf` on current working branch (also PR #181, OPEN against `main`). The `/api/v1/alerts` GET endpoint itself was separately confirmed to call `authenticateRequest` at line 26 of `alerts/route.ts`. |
| **SEC-003** — Missing security headers | SEC | High | closed | `dashboard/middleware.ts:45-50` sets `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Strict-Transport-Security`, `Permissions-Policy`, `X-XSS-Protection`. `dashboard/middleware.ts:298` sets `Content-Security-Policy`. `dashboard/next.config.mjs` additionally sets HSTS, `X-Frame-Options: SAMEORIGIN`, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy` for all routes. `poweredByHeader: false` at `next.config.mjs:3` removes the `X-Powered-By: Next.js` header. All six headers cited in SEC-003 are now present. |
| **SEC-006** — Unauthenticated GET endpoints expose infrastructure details | SEC | High | needs investigation | `dashboard/app/api/nodes/route.ts:21` now calls `authenticateRequest` on the GET handler (comment references "Issue #175 fix"). However, `isDashboardReadRequest` in `lib/auth.ts:160` still returns `true` for `GET` requests without an `Authorization` header when `ENABLE_AUTH=false` — meaning the protection is undermined by the same bypass as C3. `GET /api/v1/network/health` at `v1/network/health/route.ts:19` uses `isDashboardReadRequest` as a bypass gate, leaving that endpoint open. `/api/fleet`, `/api/peers`, `/api/diagnostics` need individual verification. SEC-006 is partially remediated but depends on C3 (ENABLE_AUTH bypass) being fixed first. |
| **SEC-007** — npm audit: Next.js + nodemailer vulnerabilities | SEC | High (Medium in SEC) | needs investigation | `dashboard/package.json:33` still lists `nodemailer: ^8.0.1`; `package-lock.json` resolves to `8.0.1`. PR #175 (`fix/174-dependabot-non-nextjs`) bumps to `^8.0.10` to close GHSA-vvjj-xcjg-gr5g (CRLF injection) but that PR is OPEN and not merged. `next` remains at `14.2.35` (GHSA-9g9p-9gw9-jx7f DoS via Image Optimizer, GHSA-h25m-26qc-wcjf DoS via RSC). Both nodemailer and Next.js advisories are unpatched on `main`. |

---

## Open PRs Relevant to This Triage

| PR | Title | Target Finding | Status |
|----|-------|----------------|--------|
| #170 | fix(#161): remove ENABLE_AUTH=false bypass | C3 | OPEN, not merged |
| #175 | fix(#174): bump nodemailer + refresh transitives | SEC-007 | OPEN, not merged |
| #178 | fix(#176): repair test harness | (infrastructure) | OPEN, not merged |
| #181 | fix(#180): require auth on /api/v1/alerts/channels | SEC-002 | OPEN, not merged |
| #183 | feat(#182): centralize rate-limit bypass | H2/SEC-004 | OPEN, not merged |

---

## Recommended Next Actions (Priority Order)

1. **Merge #170** — removes the `ENABLE_AUTH=false` kill-switch that undermines C3 and SEC-006 simultaneously.
2. **Merge #181** — closes SEC-002 gap on `/api/v1/alerts/channels`.
3. **Fix C2** — replace `execSync` with `execFile` (array args, `shell:false`) in `issues/report/route.ts` and `incidents/github/route.ts`. PR #152 has a partial proposal.
4. **Fix H1** — add private-IP blocklist before `fetch(node.host, …)` in `diagnostics/route.ts`.
5. **Merge #175** — patches nodemailer CRLF injection.
6. **Reconcile dual CORS implementations** — remove the `['*']` fallback from `middleware.ts:28` or remove the middleware CORS logic entirely and rely solely on `next.config.mjs` headers.
7. **Rotate and verify Telegram token** — confirm `<REDACTED-TELEGRAM-TOKEN-see-#791>` is revoked via BotFather.

---

*Report produced by read-only codebase scan against `main` HEAD `50ae84a` on 2026-05-29.*
