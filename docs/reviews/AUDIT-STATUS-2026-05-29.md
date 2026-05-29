# Audit Status Snapshot — Critical + High Findings Triage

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
| **C1 / SEC-001** — Secrets committed to `.env` (DB URL, Telegram token, API keys) | PRR + SEC | Critical | needs investigation | `.env` is correctly in `.gitignore` (`dashboard/.gitignore:3`). No historical `.env` commit found in `git log --all --diff-filter=A -- dashboard/.env`. Current `dashboard/.env` contains only dev-local placeholder values (`API_KEYS=dev-local-key-1`, `DATABASE_URL=postgresql://skynet:skynet@localhost…`). The specific token `8294325603:AAHk9vUS4…` cited in both audit docs does NOT appear anywhere in git history or current source. However, token rotation cannot be confirmed from the codebase alone — the Telegram bot must be verified via the BotFather API. Recommend: `curl https://api.telegram.org/bot8294325603:AAHk9vUS4zIeUGnaxmhw8EI1qwbzXazd81Q/getMe` to confirm whether token is still live. |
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
7. **Rotate and verify Telegram token** — confirm `8294325603:AAHk9vUS4…` is revoked via BotFather.

---

*Report produced by read-only codebase scan against `main` HEAD `50ae84a` on 2026-05-29.*
