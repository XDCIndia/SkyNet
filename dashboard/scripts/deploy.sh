#!/usr/bin/env bash
#
# dashboard/scripts/deploy.sh — atomic build-and-restart (#776).
#
# Root cause of the /peers ChunkLoadError outage: a build was started at
# 19:21 that never finished (no .next/BUILD_ID was written), and nothing
# in the deploy path failed loudly about it. A `next start` process cannot
# survive its `.next` being rebuilt underneath it, so it kept serving HTML
# referencing the previous build's chunk hashes while the on-disk chunks
# had already been replaced/removed — any chunk whose hash changed then
# 404/400'd for every client.
#
# This script makes the build -> restart sequence atomic and loud:
#   1. npm run build
#   2. Fail (and DO NOT restart pm2) if the build exited non-zero, or if
#      .next/BUILD_ID is missing — a successful `next build` always writes
#      it, and `next start` refuses to boot without it. Restarting pm2
#      after a build that didn't produce BUILD_ID takes the whole site
#      down rather than leaving it on the last-good build.
#   3. Only once the build is verified good: pm2 startOrRestart via
#      ecosystem.config.js (which loads .env/.env.local itself, #828)
#   4. Poll /api/v1/health until the process responds (bounded timeout)
#   5. Run the post-deploy asset smoke check (scripts/post-deploy-smoke.mjs)
#      and fail if any page or referenced chunk is not HTTP 200
#
# Usage:
#   ./scripts/deploy.sh
#
# Environment (all overridable):
#   PM2_APP_NAME     pm2 process name              (default: skynet-dashboard)
#   APP_URL          Base URL for health/smoke      (default: http://127.0.0.1:3005)
#   HEALTH_PATH      Health endpoint path            (default: /api/v1/health)
#   HEALTH_TIMEOUT   Seconds to wait for health      (default: 60)
#   HEALTH_POLL      Poll interval, seconds          (default: 2)
#   CURL_TIMEOUT     Per-request curl timeout, sec   (default: 10)
#   SMOKE_PAGES      Space-separated pages to smoke-check (default: script's own defaults)
#   RESTART_APPS     Space-separated pm2 apps to restart (order significant)
#                    (default: skynet-dashboard skynet-worker skynet-ws skynet-ethstats)
#
# This script does not pull code, install dependencies, or run migrations —
# it only makes the build/restart step of a deploy atomic. Wire it in after
# whatever step brings the working tree to the commit you want to deploy.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DASHBOARD_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

PM2_APP_NAME="${PM2_APP_NAME:-skynet-dashboard}"
APP_URL="${APP_URL:-http://127.0.0.1:3005}"
HEALTH_PATH="${HEALTH_PATH:-/api/v1/health}"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-60}"
HEALTH_POLL="${HEALTH_POLL:-2}"
CURL_TIMEOUT="${CURL_TIMEOUT:-10}"
SMOKE_PAGES="${SMOKE_PAGES:-}"
# Apps to restart. Defaults to all three that serve traffic or ingest:
# ws-server.ts and ethstats-server.ts run from source via tsx, so they only
# pick up code AND env changes on restart (#828). Override to narrow, e.g.
#   RESTART_APPS="skynet-dashboard" ./scripts/deploy.sh
# ORDER MATTERS. skynet-dashboard must restart BEFORE skynet-worker (#167):
# the dashboard comes back with RUN_BACKGROUND_JOBS=false, which stops its
# in-process copy of the 35 jobs, and only then does the worker start running
# them. Reversing this overlaps the two and double-fires the alert engine,
# duplicating every notification. A brief gap with no jobs running is the
# strictly safer failure mode than duplicate alerts.
RESTART_APPS="${RESTART_APPS:-skynet-dashboard skynet-worker skynet-ws skynet-ethstats}"

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

log()   { echo -e "${BLUE}[deploy]${NC} $*"; }
ok()    { echo -e "${GREEN}[OK]${NC}    $*"; }
warn()  { echo -e "${YELLOW}[WARN]${NC}  $*"; }
error() { echo -e "${RED}[ERROR]${NC} $*" >&2; }

# ---------------------------------------------------------------------------
# Step 1 + 2 — build, then verify it actually finished
# ---------------------------------------------------------------------------
build_and_verify() {
  cd "${DASHBOARD_DIR}"

  log "Step 1/5: npm run build (RUN_BACKGROUND_JOBS=false)"
  # RUN_BACKGROUND_JOBS=false is load-bearing here, not tidiness (#1030). Next
  # imports the root layout in every build worker to collect page data, and
  # app/layout.tsx imports @/lib/server-init unconditionally, so a bare
  # `npm run build` starts the full ~36-job scheduler suite *per worker*
  # against production Postgres. Observed on the #1029 deploy: build workers
  # (tagged version 0.3.0, distinct from the running process) logged
  # ChainIndexer, BridgeInvariants, PrivilegedOps, TreasuryWatch,
  # ExchangeFlows, MultisigWatch and WebhookQueue all failing with
  # "Circuit breaker 'database' is OPEN". The breaker tripping is what limited
  # the damage, not any safeguard we designed. An earlier build in a separate
  # worktree spawned 19 concurrent workers and saturated a connection limit.
  #
  # Some of those jobs write (MasternodeSnapshotCollector inserts into
  # masternode_snapshots; the alert engine writes alerts), so on a quieter
  # database they would succeed — build-time processes mutating production
  # data during a deploy.
  #
  # This also matches how the app is actually run: pm2 starts the web process
  # with RUN_BACKGROUND_JOBS=false as well, because only skynet-worker is
  # meant to run jobs. Build-time page-data collection needs no scheduler.
  if ! RUN_BACKGROUND_JOBS=false npm run build; then
    error "npm run build exited non-zero — pm2 was NOT restarted. Previous build/process is untouched."
    exit 1
  fi

  log "Step 2/5: verifying .next/BUILD_ID was written"
  if [[ ! -s "${DASHBOARD_DIR}/.next/BUILD_ID" ]]; then
    error ".next/BUILD_ID is missing or empty after a build that reported success."
    error "This is the exact failure mode behind #776: a build that didn't really"
    error "finish, followed by a restart, which takes the site down because"
    error "'next start' refuses to boot without BUILD_ID. Refusing to restart pm2."
    exit 1
  fi

  local build_id
  build_id="$(cat "${DASHBOARD_DIR}/.next/BUILD_ID")"
  ok "Build verified — BUILD_ID=${build_id}"
}

# ---------------------------------------------------------------------------
# Step 3 — restart pm2 (only reached if the build was verified above)
# ---------------------------------------------------------------------------
restart_pm2() {
  # Restart THROUGH the ecosystem config, not by process name with
  # --update-env. ecosystem.config.js now loads .env/.env.local itself (#828),
  # so startOrRestart below re-reads the file and applies the
  # real configuration regardless of which shell this runs from.
  #
  # `--update-env` is deliberately NOT used: it REPLACES the process env with
  # the invoking shell's, which is how DATABASE_URL was silently stripped from
  # three processes on 2026-07-28, sending them all to lib/env.ts's dev fallback
  # on port 5432 while Postgres listens on 5433.
  local config="${DASHBOARD_DIR}/ecosystem.config.js"
  if [[ ! -f "${config}" ]]; then
    error "ecosystem.config.js not found at ${config} — cannot restart safely."
    return 1
  fi

  # The config throws if DATABASE_URL is absent from both env files, so this
  # doubles as a pre-flight: if it cannot even be loaded, do not touch pm2.
  if ! node -e "require('${config}')" 2>/dev/null; then
    error "ecosystem.config.js failed to load — refusing to restart."
    error "Most likely DATABASE_URL is missing from .env and .env.local. Details:"
    node -e "require('${config}')" 2>&1 | tail -3 >&2 || true
    return 1
  fi
  ok "ecosystem.config.js loads cleanly (env files present, DATABASE_URL set)"

  # ws-server.ts and ethstats-server.ts run straight from source via tsx, so
  # they only pick up changes on restart — and deploy.sh restarting only the
  # dashboard is exactly how stale code and stale env survived a deploy.
  # Restart every app named in RESTART_APPS. Browser sockets and node ethstats
  # sockets both reconnect automatically, so the cost is a brief blip rather
  # than lost data; running stale code is the worse failure.
  # Use startOrRestart, NOT restart. `pm2 restart <config> --only <app>`
  # restarts whatever definition pm2 already has for that name and ignores the
  # file — so a process started by hand as `npm start -p 3005` stayed on that
  # stale definition, which does not boot, and the dashboard went down with 15
  # failed restarts. `startOrRestart` applies the definition from the file
  # (correct script path, args, cwd and env) and starts the app if it is absent,
  # which also removes the need to pre-check whether it is running.
  log "Step 3/5: pm2 startOrRestart via ecosystem.config.js (apps: ${RESTART_APPS})"
  for app in ${RESTART_APPS}; do
    if ! pm2 startOrRestart "${config}" --only "${app}"; then
      error "pm2 startOrRestart failed for '${app}'."
      error "Check 'pm2 describe ${app}' and logs/${app#skynet-}.err.log before retrying."
      return 1
    fi
    ok "pm2 started/restarted from config: ${app}"
  done
}

# ---------------------------------------------------------------------------
# Step 4 — poll health until the restarted process responds
#
# This intentionally starts polling right after restart_pm2() returns rather
# than first waiting for every RESTART_APPS member to report "online" in pm2
# (#938). Two reasons:
#   1. pm2 "online" only means the process has been spawned, not that it has
#      finished its own startup work — skynet-worker being "online" doesn't
#      mean it has connected and written its first heartbeat yet, which is
#      the actual thing the `jobs` health check depends on. Gating on pm2
#      state would still race the same heartbeat write; it would just move
#      the race to a different, equally arbitrary point in time.
#   2. /api/v1/health is already the single source of truth for "is the
#      whole system, including the worker's heartbeat, actually ready" — that
#      is its entire job. Re-deriving readiness here from pm2 process state
#      for a hardcoded RESTART_APPS list would duplicate that logic and drift
#      from it (e.g. if RESTART_APPS is narrowed via the env var, or a future
#      health check gains a dependency this script doesn't know about).
# Polling to the full HEALTH_TIMEOUT budget (below) already absorbs the
# startup skew between the dashboard and the worker; that is the general
# fix, and it doesn't need a companion pm2-state wait.
# ---------------------------------------------------------------------------
wait_for_health() {
  local health_url="${APP_URL}${HEALTH_PATH}"
  local deadline=$(( $(date +%s) + HEALTH_TIMEOUT ))

  log "Step 4/5: polling ${health_url} (timeout ${HEALTH_TIMEOUT}s)"

  # Tracks the most recently observed status and when it started, so that if
  # we run out the clock we can report how long the LAST observation
  # persisted rather than just that it happened once (#938).
  local last_code=""
  local last_code_since=""

  while (( $(date +%s) < deadline )); do
    local http_code
    http_code=$(curl -sS -o /dev/null -w '%{http_code}' \
      --max-time "${CURL_TIMEOUT}" "${health_url}" 2>/dev/null || echo "")

    # Any real HTTP response (200 healthy, 503 degraded-but-up, 500
    # app-level-down-but-responding) means the process is accepting
    # connections, which is what this step verifies.
    #
    # It must be a REAL status code. `curl -w '%{http_code}'` prints the
    # literal "000" when it cannot connect at all — it does not print an
    # empty string — so an `[[ -n ]]` test passes on the very first poll
    # while the app is still starting, reports "responded (HTTP 000)", and
    # hands a dead port to the smoke check in step 5. That made the gate
    # fail every deploy spuriously, which is worse than having no gate:
    # a check that cries wolf gets ignored, and then a real outage slips
    # through. Only 1xx-5xx counts as up; "000" (or a curl failure that
    # produced no output at all, caught by the `|| echo ""` above) is treated
    # below exactly like any other not-yet-up response and keeps polling.
    if [[ "${http_code}" =~ ^[1-5][0-9][0-9]$ ]]; then
      # The process is up. Now decide whether it is HEALTHY, which is a
      # different question and became a meaningful one with #809: the beacon
      # now returns 503 when the DB *write* path is broken while reads still
      # succeed. Treating that as success would let a deploy that broke writes
      # report itself green — exactly the blindness #809 fixed in the endpoint,
      # reintroduced one layer up in the gate.
      if [[ "${http_code}" == "200" ]]; then
        ok "Health endpoint healthy (HTTP 200) after restart"
        return 0
      fi

      if [[ "${ALLOW_DEGRADED_HEALTH:-0}" == "1" ]]; then
        warn "Health endpoint responded HTTP ${http_code} (degraded) — continuing because ALLOW_DEGRADED_HEALTH=1"
        return 0
      fi
    fi

    # Non-200 (including "000"/unreachable) is RETRYABLE here, not terminal
    # (#938). RESTART_APPS restarts skynet-dashboard before skynet-worker (see
    # the comment above RESTART_APPS) precisely so the dashboard comes back
    # with RUN_BACKGROUND_JOBS=false before the worker starts — which means
    # the `jobs` check (reading the worker's heartbeat) is GUARANTEED to see a
    # stale/missing heartbeat for a real window on every deploy, and /health
    # correctly reports 503 for it. Bailing out on the first such poll turned
    # a known, temporary side effect of that ordering into a guaranteed
    # false-positive rollback trigger, discarding up to 58s of HEALTH_TIMEOUT.
    # #809 is not weakened by this: a real non-200 is still never treated as
    # success (only the `== "200"` branch above returns success) — it is only
    # given the rest of the timeout budget to resolve before the verdict below
    # fails the deploy.
    local observed="${http_code:-000}"
    if [[ "${observed}" != "${last_code}" ]]; then
      last_code="${observed}"
      last_code_since=$(date +%s)
    fi

    sleep "${HEALTH_POLL}"
  done

  local persisted=$(( $(date +%s) - last_code_since ))
  if [[ "${last_code}" == "000" ]]; then
    error "Health endpoint at ${health_url} never responded with a real HTTP status — connection failed/refused for the full ${persisted}s (timeout ${HEALTH_TIMEOUT}s). The app never became reachable."
  else
    error "Health endpoint responded HTTP ${last_code} for the full ${persisted}s (timeout ${HEALTH_TIMEOUT}s) — the app is up but never became healthy."
    error "Inspect ${health_url} (503 = a component such as db_write is down; see #809)."
    error "To deploy anyway — e.g. when the degradation is what you are fixing — re-run with ALLOW_DEGRADED_HEALTH=1."
  fi
  return 1
}

# ---------------------------------------------------------------------------
# Step 5 — post-deploy asset smoke check
# ---------------------------------------------------------------------------
run_smoke_check() {
  log "Step 5/5: post-deploy asset smoke check"
  # shellcheck disable=SC2086
  node "${SCRIPT_DIR}/post-deploy-smoke.mjs" "${APP_URL}" ${SMOKE_PAGES}
}

main() {
  log "Atomic build-and-restart starting for ${PM2_APP_NAME} (${APP_URL})"

  build_and_verify
  restart_pm2

  if ! wait_for_health; then
    # The specific reason (never reachable vs. reachable-but-unhealthy for
    # the whole timeout) was already reported by wait_for_health above —
    # don't restate a specific claim ("never became reachable") here that may
    # not be true; a 503-for-the-full-timeout deploy demonstrably WAS
    # reachable, it just never turned healthy (#938).
    error "Deploy FAILED: health check did not pass within ${HEALTH_TIMEOUT}s of restart. Manual investigation needed — do not assume the previous build is still serving."
    exit 1
  fi

  if ! run_smoke_check; then
    error "Deploy FAILED: post-deploy smoke check found broken assets. See failures above."
    exit 1
  fi

  ok "Deploy successful — build verified, pm2 restarted, health responding, all assets smoke-checked clean."
}

main "$@"
