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

## 6. Slice 2 outcome: unversioned tree (#1099)

Per-route result of the caller + v1-twin audit (grep of dashboard/, mobile/, sdk/, agent/, agents/, deploy/, scripts/, docs/, openapi.yaml). "Twin" = same-path route under `app/api/v1`. Only 2 of 30 routes qualified for redirect or delete; the rest have no v1 twin or a v1 route of a different shape, and live callers depend on them, so they are left as-is.

| route | outcome | reason |
|---|---|---|
| `admin/retention` | DELETED | v1 twin runs the same job; no caller anywhere (only openapi + an auth-guard test entry, both updated). Unverified: external cron using `ADMIN_API_KEY` |
| `metrics/prometheus` | 308 to `/api/v1/metrics` | was a literal alias delegating to v1 (identical body); no in-repo caller; external scrapers must follow 308 (Prometheus does by default) |
| `metrics` | left | v1 `/metrics` is Prometheus text; this is a JSON node-metrics payload. Not compatible. No in-repo caller (docs only) |
| `nodes` (GET/POST/DELETE) | left | v1 `nodes` is GET-only; shape differs (`pagination` vs `total`/`timestamp`, `latest_block` vs `block_height`, public-field filtering). Callers: `app/upgrades/page.tsx:282`, `mobile/screens/DashboardScreen.tsx:32`, `tests/regressions-week.spec.ts:214` |
| `nodes/[id]/metrics` | left | no v1 twin (v1 has `nodes/[id]/metrics/history`, a different route); no in-repo caller |
| `notifications` (GET/PATCH) | left | v1 `notifications` is POST-only incident intake; used by `app/upgrades/page.tsx:202,217,235` |
| `upgrades` (GET/POST/PATCH) | left | v1 `upgrades` is a different resource (`protocol_upgrades` descriptors vs rollout `upgrade_plans`); used by `app/upgrades/page.tsx:271,314,347` |
| `upgrades/[id]/{audit,cancel,continue,execute,logs,pause,progress,resume}`, `upgrades/review` | left | no v1 twin; used by `UpgradeProgressPanel.tsx`, `lib/rollout-gate-client.ts`, `app/upgrades/page.tsx:254` |
| `fleet`, `fleet/health` | left | no same-path v1 twin; `app/peers/page.tsx:201`, `app/fleet/components/NodeComparison.tsx:84` read `/api/fleet` |
| `peers`, `peers/ban` | left | no v1 twin; `app/peers/page.tsx:168,369,390` |
| `incidents/replay` | left | no v1 twin; `app/incidents/replay/page.tsx:206` |
| `security/{audit,expiry,frontend-integrity,nodes}` | left | no v1 twin; `app/security/page.tsx`, `app/node-scanner/page.tsx:112` |
| `collector`, `diagnostics`, `export/social-card`, `internal/metrics`, `localnet/status` | left | out of scope per section 3 (no v1 twin; `localnet/status` used by `LocalnetContent.tsx:26`) |

Remaining for #1099: the "move under v1 and leave 308" plan for twin-less routes with callers, and the whole v2 plan.

## 7. v2 fold (#1099)

Decision change vs section 3: v2 paths are NOT redirected (308). Nodes and Prometheus/OTLP exporters POST to v2 (`telemetry/report`, `telemetry/push`, `telemetry/prom/write`, `telemetry/otlp/v1/metrics`, `nodes/[id]/actions`) and must keep working byte-for-byte, so each v2 route is a thin re-export of the v1 handler (`export { ... } from '@/app/api/v1/<same path>/route'`, plus a literal `dynamic` where the original had one). Rate limiting and middleware still apply to the v2 path.

Only 1 of 31 v2 routes had a same-path v1 twin; the other 30 were `git mv`'d to the same relative path under `app/api/v1/` (no collisions; checked with `ls`).

| v2 route | outcome |
|---|---|
| `network/health` | LEFT. v1 twin exists but differs: v2 is unauthenticated, CORS, response key `health` (online/offline/syncing/avgPeers), read-only; v1 requires auth, key `data` (healthyNodes/nakamoto), and INSERTs into `network_health`. No in-repo caller either way |
| `network/height`, `fleet/history`, `fleet/peers`, `audit`, `costs`, `leaderboard`, `watchdog`, `chatops/webhook`, `mesh/{optimize,topology}`, `optimize/{score,history/[nodeId]}`, `peers/inject`, `nodes/benchmark`, `nodes/[id]/{actions,diagnosis,score}`, `validators/[address]/{history,scorecard}`, `admin/broadcasts` (+`audience`, `[id]/deliveries`, `[id]/resend`) | MOVED to v1 same path; v2 re-exports |
| `telemetry/{route,nodes,usage,push,report,prom/write,otlp/v1/metrics}` | MOVED to v1 same path; v2 re-exports (ingestion paths stay served, not redirected) |

Callers repointed to v1: `components/NodeBenchmarkPage.tsx`, `app/{peers,fleet,incidents/replay,alerts/broadcasts}`, `app/nodes/[id]/page.tsx`, `PeerInjectionWidget.tsx`, `alerts/components/shared.tsx`, `LogViewerPanel.tsx`. mobile/ and sdk/ had no v2 callers.

Left calling v2 (deployed on remote hosts; alias keeps them working): `agents/skyone/agent.test.sh` expectation of `/api/v2/peers/healthy` (that route never existed in v2, v1 has `peers/healthy`; pre-existing 404), and node/agent POSTs to `/api/v2/telemetry/*` (not found by in-repo grep outside docs; external). Docs mentioning v2 paths are unchanged.

## 8. Slice 3 outcome: unversioned routes moved under v1 (#1099)

The 28 routes marked "left" in section 6 now live under `/api/v1`. Each old path is a thin file that re-exports the same handlers (not a redirect), so UI, mobile, agents and external callers keep identical behaviour, including POST/PATCH/DELETE bodies. In-repo callers (dashboard, mobile) use the v1 path. Old paths are `deprecated: true` in `dashboard/openapi.yaml`.

| old path (deprecated) | v1 path |
|---|---|
| `/api/collector` | `/api/v1/collector` |
| `/api/diagnostics` | `/api/v1/diagnostics` |
| `/api/export/social-card` | `/api/v1/export/social-card` |
| `/api/fleet/health` | `/api/v1/fleet/health` |
| `/api/fleet` | `/api/v1/fleet` |
| `/api/incidents/replay` | `/api/v1/incidents/replay` |
| `/api/internal/metrics` | `/api/v1/internal/metrics` |
| `/api/localnet/status` | `/api/v1/localnet/status` |
| `/api/metrics` | `/api/v1/metrics/nodes` |
| `/api/nodes` | `/api/v1/fleet/nodes` |
| `/api/nodes/[id]/metrics` | `/api/v1/fleet/nodes/[id]/metrics` |
| `/api/notifications` | `/api/v1/notifications/inbox` |
| `/api/peers` | `/api/v1/peers` |
| `/api/peers/ban` | `/api/v1/peers/ban` |
| `/api/security/audit` | `/api/v1/security/audit` |
| `/api/security/expiry` | `/api/v1/security/expiry` |
| `/api/security/frontend-integrity` | `/api/v1/security/frontend-integrity` |
| `/api/security/nodes` | `/api/v1/security/nodes` |
| `/api/upgrades` | `/api/v1/upgrade-plans` |
| `/api/upgrades/[id]/audit` | `/api/v1/upgrade-plans/[id]/audit` |
| `/api/upgrades/[id]/cancel` | `/api/v1/upgrade-plans/[id]/cancel` |
| `/api/upgrades/[id]/continue` | `/api/v1/upgrade-plans/[id]/continue` |
| `/api/upgrades/[id]/execute` | `/api/v1/upgrade-plans/[id]/execute` |
| `/api/upgrades/[id]/logs` | `/api/v1/upgrade-plans/[id]/logs` |
| `/api/upgrades/[id]/pause` | `/api/v1/upgrade-plans/[id]/pause` |
| `/api/upgrades/[id]/progress` | `/api/v1/upgrade-plans/[id]/progress` |
| `/api/upgrades/[id]/resume` | `/api/v1/upgrade-plans/[id]/resume` |
| `/api/upgrades/review` | `/api/v1/upgrade-plans/review` |

Where the plain v1 path was already a different resource, a distinct sub-path was used: `metrics` (v1 `/metrics` is Prometheus text), `nodes` (v1 `/nodes` is GET-only with another shape), `notifications` (v1 is POST incident intake), `upgrades` (v1 `/upgrades` is protocol descriptors; these are rollout plans). Removing the old paths is a later release; v2 is tracked separately.
