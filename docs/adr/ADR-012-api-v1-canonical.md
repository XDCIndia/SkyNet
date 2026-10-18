# ADR-012: v1 Is the Canonical API; Unversioned and v2 Are Deprecated

- **Status:** **Proposed**
- **Date:** 2026-10-18
- **Issue:** [#1099](https://github.com/XDCIndia/SkyNet/issues/1099)
- **Deciders:** SkyNet maintainers (XDCIndia)
- **Category:** API surface / Security

---

## 1. Context

Three API trees exist under `dashboard/app/api` (counts from #1099, main @ b16062d):

| tree | routes | notes |
|---|---|---|
| `/api/v1` | 243 | called by mobile and both SDKs |
| `/api/v2` | 31 | 6 names overlap v1 |
| unversioned `/api/{admin,fleet,incidents,metrics,nodes,notifications,peers,security,upgrades}` | 26 | 9 names overlap v1; different response shapes (e.g. `nodes`) |

Until this ADR's companion change, `middleware.ts` applied rate limiting only to `/api/v1/` and `/api/v2/`, so the unversioned tree had none (#976 was one instance). Every fix must otherwise be made in up to three places.

## 2. Decision

1. **`/api/v1` is the canonical, supported API.** New routes go under `/api/v1` only.
2. **Unversioned `/api/*` and `/api/v2/*` are deprecated.** They are redirected (308) to v1 and deleted one release later.
3. **Rate limiting applies to every `/api/` path.** Allowlist: `/api/health` (liveness probe, `docker-compose.yml:18`). Additions need an ADR amendment.

Step 3 ships with this ADR. Steps 1-2 are executed per the plan below.

## 3. Redirect / move plan

Route moves are NOT part of this ADR's PR. Each row is a follow-up PR.

| group | action | note |
|---|---|---|
| unversioned `nodes`, `peers`, `fleet`, `incidents`, `metrics`, `notifications`, `security`, `upgrades`, `admin` with a v1 twin | body becomes `308` to the v1 path; delete after one release | response shapes differ: check consumers before redirecting; publish shape diff in the PR |
| unversioned routes with no v1 twin | move under `app/api/v1/`, leave a `308` at the old path | |
| v2 routes with a v1 twin (`fleet`, `nodes`, `peers`, `admin`, `network`, `validators`; confirm by `ls`) | `308` to v1; delete after one release | |
| v2-only: `audit`, `chatops`, `costs`, `leaderboard`, `mesh`, `optimize`, `telemetry`, `watchdog` | move under `app/api/v1/`; keep `308` from old path | |
| `/api/v2/telemetry/prom/write`, `/api/v2/telemetry/otlp/v1/metrics` | keep the old path working (serve, do not redirect): Prometheus remote-write and OTLP exporters may not follow 308 on POST | external config references this path |
| `cron/*`, `internal/metrics`, `collector`, `diagnostics`, `export`, `localnet` | out of scope here; `cron` is tracked in #1096; decide per route | |

Rate limits apply to the old paths throughout, since all `/api/` is covered.

## 4. Consequences

- One tree to fix and secure; no limiter bypass by choosing an unversioned path.
- Previously unlimited unversioned callers now get the `public` tier (60 req/min/IP) or `authenticated` tier (600/min/key). Any in-house poller on an unversioned path may hit 429 (unverified: no caller inventory done).
- `docker-compose.yml:18` probes `/api/health`, but no `app/api/health` route exists (grep of `app/api`); that probe returns 404 today. Out of scope; the allowlist entry is for when it exists.

## 5. Open questions for the owner

- Release window before deleting the redirects.
- Whether `cron/*` callers (scheduler IPs) need an allowlist or a key; see #1096.
