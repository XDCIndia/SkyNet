#!/usr/bin/env bash
# scripts/deploy.sh
#
# Canonical deploy script for XDC SkyNet (production, operator-run).
# Replaces the manual "ssh + git pull + npm install + build + pm2 restart" workflow.
#
# Features:
#   - Pre-deploy state capture for automatic rollback
#   - git fetch + hard reset to origin/main
#   - npm ci (reproducible installs)
#   - db:migrate (Day 1 unified path)
#   - Clean Next.js build
#   - pm2 restart with env update
#   - Health + endpoint smoke-test
#   - Auto-rollback on failure (build crash or smoke failure)
#   - Telemetry log to /var/log/skynet-deploys/<timestamp>.log
#   - Injects NEXT_PUBLIC_BUILD_SHA into the build
#
# Usage:
#   sudo ./scripts/deploy.sh
#
# Environment:
#   WORKSPACE_DIR   Root of the repo on the server (default: /root/workspace/SkyNet)
#   DASHBOARD_DIR   Subdir with Next.js app       (default: $WORKSPACE_DIR/dashboard)
#   PM2_APP_NAME    pm2 process name               (default: skynet-dashboard)
#   PM2_WORKER_NAME background-jobs worker, restarted with the app (default: skynet-worker; empty = skip)
#   APP_URL         Base URL for smoke test        (default: http://127.0.0.1:3005)
#   LOG_DIR         Directory for telemetry logs   (default: /var/log/skynet-deploys)
#   HEALTH_TIMEOUT  Seconds to wait for health     (default: 60)
#   HEALTH_POLL     Poll interval (seconds)        (default: 2)
#   DRY_RUN         Set to 1 to skip pm2/git       (default: unset)

set -euo pipefail
umask 077

# Resolve before any cd: $0 is relative when run as `bash scripts/deploy.sh`.
SCRIPT_DIR="$(dirname "$(realpath "$0")")"

# ---------------------------------------------------------------------------
# Configuration (all overridable via environment)
# ---------------------------------------------------------------------------
WORKSPACE_DIR="${WORKSPACE_DIR:-/root/workspace/SkyNet}"
DASHBOARD_DIR="${DASHBOARD_DIR:-${WORKSPACE_DIR}/dashboard}"
PM2_APP_NAME="${PM2_APP_NAME:-skynet-dashboard}"
PM2_WORKER_NAME="${PM2_WORKER_NAME-skynet-worker}"
APP_URL="${APP_URL:-http://127.0.0.1:3005}"
LOG_DIR="${LOG_DIR:-/var/log/skynet-deploys}"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-60}"
HEALTH_POLL="${HEALTH_POLL:-2}"
CURL_TIMEOUT="${CURL_TIMEOUT:-10}"
DRY_RUN="${DRY_RUN:-0}"

# Internal state
TIMESTAMP=$(date -u '+%Y%m%dT%H%M%SZ')
LOG_FILE="${LOG_DIR}/${TIMESTAMP}.log"
# Pre-deploy state (including the .env backup) lives in a private, 0700
# directory — never directly in world-readable /tmp.
PRE_DEPLOY_DIR=$(mktemp -d "${TMPDIR:-/tmp}/skynet-pre-deploy.XXXXXXXX")
chmod 700 "${PRE_DEPLOY_DIR}"
PRE_DEPLOY_SHA_FILE="${PRE_DEPLOY_DIR}/pre-deploy.sha"
PRE_DEPLOY_ENV_BACKUP="${PRE_DEPLOY_DIR}/env.${TIMESTAMP}"
PRE_DEPLOY_PM2_FILE="${PRE_DEPLOY_DIR}/pm2.json"

DEPLOY_START_EPOCH=$(date +%s)
ROLLED_BACK=false
PRE_SHA=""
POST_SHA=""
BUILD_SIZE=""

# ---------------------------------------------------------------------------
# Colours
# ---------------------------------------------------------------------------
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

# ---------------------------------------------------------------------------
# Logging — writes to both stdout and the telemetry log file
# ---------------------------------------------------------------------------
setup_logging() {
  mkdir -p "${LOG_DIR}"
  # All subsequent output goes to both the terminal and the log file
  exec > >(tee -a "${LOG_FILE}") 2>&1
}

log()     { echo -e "${BLUE}[deploy]${NC} $*"; }
ok()      { echo -e "${GREEN}[OK]${NC}    $*"; }
warn()    { echo -e "${YELLOW}[WARN]${NC}  $*"; }
error()   { echo -e "${RED}[ERROR]${NC} $*"; }
section() { echo ""; echo -e "${BLUE}=== $* ===${NC}"; }

# ---------------------------------------------------------------------------
# Idempotency guard — if the working tree is already at origin/main with no
# changes, the script is a no-op rather than a destructive double-run.
# ---------------------------------------------------------------------------
check_idempotent() {
  local local_sha origin_sha
  local_sha=$(git -C "${WORKSPACE_DIR}" rev-parse HEAD 2>/dev/null || echo "none")
  origin_sha=$(git -C "${WORKSPACE_DIR}" ls-remote origin refs/heads/main 2>/dev/null | cut -f1 || echo "none")

  if [[ "${local_sha}" == "${origin_sha}" && -n "${origin_sha}" && "${origin_sha}" != "none" ]]; then
    log "Already at origin/main (${local_sha:0:8}) — nothing to deploy."
    log "To force a redeploy, push a new commit."
    exit 0
  fi
}

# ---------------------------------------------------------------------------
# Stage 1 — Capture pre-deploy state
# ---------------------------------------------------------------------------
capture_pre_deploy_state() {
  section "Stage 1: Capturing pre-deploy state"

  cd "${WORKSPACE_DIR}"

  # Current commit SHA
  PRE_SHA=$(git rev-parse HEAD)
  echo "${PRE_SHA}" > "${PRE_DEPLOY_SHA_FILE}"
  log "Pre-deploy SHA: ${PRE_SHA:0:12} → saved to ${PRE_DEPLOY_SHA_FILE}"

  # .env backup (if it exists) — contains secrets, keep it 0600 in the
  # private pre-deploy directory.
  if [[ -f "${DASHBOARD_DIR}/.env" ]]; then
    cp "${DASHBOARD_DIR}/.env" "${PRE_DEPLOY_ENV_BACKUP}"
    chmod 600 "${PRE_DEPLOY_ENV_BACKUP}"
    log ".env backed up to ${PRE_DEPLOY_ENV_BACKUP}"
  elif [[ -f "${DASHBOARD_DIR}/.env.local" ]]; then
    cp "${DASHBOARD_DIR}/.env.local" "${PRE_DEPLOY_ENV_BACKUP}.local"
    chmod 600 "${PRE_DEPLOY_ENV_BACKUP}.local"
    log ".env.local backed up to ${PRE_DEPLOY_ENV_BACKUP}.local"
  else
    warn "No .env or .env.local found — skipping env backup"
  fi

  # pm2 state snapshot
  if command -v npx &>/dev/null; then
    npx pm2 jlist > "${PRE_DEPLOY_PM2_FILE}" 2>/dev/null || true
    log "pm2 state saved to ${PRE_DEPLOY_PM2_FILE}"
  fi

  ok "Pre-deploy state captured"
}

# ---------------------------------------------------------------------------
# Stage 2 — Pull latest code
# ---------------------------------------------------------------------------
pull_latest() {
  section "Stage 2: Pulling latest code"

  cd "${WORKSPACE_DIR}"

  if [[ "${DRY_RUN}" == "1" ]]; then
    warn "DRY_RUN=1 — skipping git fetch/reset"
    return
  fi

  git fetch origin main
  git reset --hard origin/main

  POST_SHA=$(git rev-parse HEAD)
  log "Updated: ${PRE_SHA:0:12} → ${POST_SHA:0:12}"
  ok "Code updated to origin/main"
}

# ---------------------------------------------------------------------------
# Stage 3 — Install dependencies + migrate + build
# ---------------------------------------------------------------------------
build_app() {
  section "Stage 3: Install + migrate + build"

  cd "${DASHBOARD_DIR}"

  log "Running npm ci (reproducible install)..."
  npm ci

  log "Running db:migrate..."
  npm run db:migrate

  log "Removing stale .next build cache..."
  rm -rf .next

  # Inject build SHA so /api/v1/health.version is accurate
  local build_sha
  build_sha=$(git -C "${WORKSPACE_DIR}" rev-parse --short HEAD 2>/dev/null || echo "unknown")
  export NEXT_PUBLIC_BUILD_SHA="${build_sha}"
  log "NEXT_PUBLIC_BUILD_SHA=${build_sha}"

  log "Building Next.js..."
  npm run build

  # Capture build artifact size for telemetry
  if [[ -d ".next" ]]; then
    BUILD_SIZE=$(du -sh .next 2>/dev/null | cut -f1 || echo "unknown")
    log ".next build size: ${BUILD_SIZE}"
  fi

  ok "Build complete"
}

# The worker runs the same checkout via tsx, so it must restart with the app:
# /api/v1/health stays 'degraded' until the worker writes worker.heartbeat.
pm2_restart_apps() {
  npx pm2 restart "${PM2_APP_NAME}" --update-env
  if [[ -n "${PM2_WORKER_NAME}" ]] && npx pm2 describe "${PM2_WORKER_NAME}" >/dev/null 2>&1; then
    npx pm2 restart "${PM2_WORKER_NAME}" --update-env
  fi
}

# ---------------------------------------------------------------------------
# Stage 4 — Restart pm2
# ---------------------------------------------------------------------------
restart_pm2() {
  section "Stage 4: Restarting pm2"

  if [[ "${DRY_RUN}" == "1" ]]; then
    warn "DRY_RUN=1 — skipping pm2 restart"
    return
  fi

  # Export build SHA for pm2 env propagation
  local build_sha
  build_sha=$(git -C "${WORKSPACE_DIR}" rev-parse --short HEAD 2>/dev/null || echo "unknown")
  export NEXT_PUBLIC_BUILD_SHA="${build_sha}"

  pm2_restart_apps
  ok "pm2 restarted: ${PM2_APP_NAME} ${PM2_WORKER_NAME}"
}

# ---------------------------------------------------------------------------
# Stage 5 — Smoke test (delegates to smoke-test.sh)
# ---------------------------------------------------------------------------
run_smoke_test() {
  section "Stage 5: Smoke test"

  local smoke_script
  smoke_script="${SCRIPT_DIR}/smoke-test.sh"

  if [[ ! -f "${smoke_script}" ]]; then
    error "smoke-test.sh not found at ${smoke_script}"
    return 1
  fi

  chmod +x "${smoke_script}"
  BASE_URL="${APP_URL}" \
  HEALTH_TIMEOUT="${HEALTH_TIMEOUT}" \
  HEALTH_POLL="${HEALTH_POLL}" \
  CURL_TIMEOUT="${CURL_TIMEOUT}" \
    "${smoke_script}"
}

# ---------------------------------------------------------------------------
# Rollback path
# ---------------------------------------------------------------------------
perform_rollback() {
  local reason="${1:-smoke-test failure}"
  section "ROLLBACK: ${reason}"
  ROLLED_BACK=true

  local pre_sha
  pre_sha=$(cat "${PRE_DEPLOY_SHA_FILE}" 2>/dev/null || echo "")

  if [[ -z "${pre_sha}" ]]; then
    error "Cannot rollback — pre-deploy SHA file missing: ${PRE_DEPLOY_SHA_FILE}"
    page_operator "Rollback FAILED: no pre-deploy SHA. MANUAL RECOVERY NEEDED."
    return 1
  fi

  log "Rolling back to ${pre_sha:0:12} ..."

  if [[ "${DRY_RUN}" != "1" ]]; then
    cd "${WORKSPACE_DIR}"
    git reset --hard "${pre_sha}"
  fi

  # Restore .env if it was changed
  if [[ -f "${PRE_DEPLOY_ENV_BACKUP}" ]]; then
    cp "${PRE_DEPLOY_ENV_BACKUP}" "${DASHBOARD_DIR}/.env"
    log ".env restored from backup"
  elif [[ -f "${PRE_DEPLOY_ENV_BACKUP}.local" ]]; then
    cp "${PRE_DEPLOY_ENV_BACKUP}.local" "${DASHBOARD_DIR}/.env.local"
    log ".env.local restored from backup"
  fi

  # Rebuild from rolled-back code
  log "Rebuilding from rolled-back commit..."
  cd "${DASHBOARD_DIR}"
  rm -rf .next

  local build_sha
  build_sha=$(git -C "${WORKSPACE_DIR}" rev-parse --short HEAD 2>/dev/null || echo "unknown")
  export NEXT_PUBLIC_BUILD_SHA="${build_sha}"

  if ! npm run build; then
    error "Build FAILED during rollback — MANUAL RECOVERY NEEDED"
    page_operator "Build failed during rollback at ${pre_sha:0:12}. Dashboard is DOWN. MANUAL RECOVERY NEEDED."
    return 1
  fi

  if [[ "${DRY_RUN}" != "1" ]]; then
    pm2_restart_apps
    log "pm2 restarted with rolled-back build"
  fi

  # Re-run smoke test on rolled-back state
  log "Re-running smoke test on rolled-back state..."
  if ! run_smoke_test; then
    error "Smoke test STILL FAILING after rollback"
    page_operator "Smoke test failing AFTER rollback to ${pre_sha:0:12}. Dashboard may be DOWN. MANUAL RECOVERY NEEDED."
    return 1
  fi

  ok "Rollback successful — dashboard is healthy at ${pre_sha:0:12}"
}

# ---------------------------------------------------------------------------
# Operator pager (structured log + stderr — wire to PagerDuty/Slack as needed)
# ---------------------------------------------------------------------------
page_operator() {
  local message="$1"
  echo ""
  echo "=================================================================="
  echo "  MANUAL RECOVERY NEEDED"
  echo "  Time:    $(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  echo "  Message: ${message}"
  echo "  Log:     ${LOG_FILE}"
  echo "=================================================================="
  echo ""
  # Extension point: add curl to PagerDuty / Slack webhook here
  # curl -s -X POST "https://hooks.slack.com/..." -d "{\"text\":\"${message}\"}"
}

# ---------------------------------------------------------------------------
# Telemetry summary written at end of deploy (success or rollback)
# ---------------------------------------------------------------------------
write_telemetry() {
  local deploy_end_epoch
  deploy_end_epoch=$(date +%s)
  local total_seconds=$(( deploy_end_epoch - DEPLOY_START_EPOCH ))

  section "Telemetry summary"
  cat <<EOF
{
  "timestamp":       "${TIMESTAMP}",
  "pre_commit":      "${PRE_SHA:-unknown}",
  "post_commit":     "${POST_SHA:-unknown}",
  "build_size":      "${BUILD_SIZE:-unknown}",
  "rolled_back":     ${ROLLED_BACK},
  "duration_seconds": ${total_seconds},
  "log_file":        "${LOG_FILE}"
}
EOF
  log "Total deploy duration: ${total_seconds}s"
  log "Telemetry log: ${LOG_FILE}"
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
main() {
  setup_logging

  log "XDC SkyNet deploy started — ${TIMESTAMP}"
  log "WORKSPACE_DIR=${WORKSPACE_DIR}"
  log "PM2_APP_NAME=${PM2_APP_NAME}"
  log "APP_URL=${APP_URL}"
  [[ "${DRY_RUN}" == "1" ]] && warn "DRY_RUN mode active — destructive steps skipped"

  # Idempotency guard — no-op if already at origin/main
  check_idempotent

  # Stage 1: capture rollback state
  capture_pre_deploy_state

  # Stage 2: pull latest code
  pull_latest

  # Stage 3: build (caught early so we skip pm2 restart on build crash)
  if ! build_app; then
    error "Build failed — triggering rollback (pm2 was NOT restarted)"
    perform_rollback "build crash"
    write_telemetry
    exit 1
  fi

  # Stage 4: restart pm2
  restart_pm2

  # Stage 5: smoke test
  if ! run_smoke_test; then
    error "Smoke test failed — triggering auto-rollback"
    perform_rollback "smoke-test failure"
    write_telemetry
    exit 1
  fi

  # All good
  write_telemetry
  echo ""
  echo -e "${GREEN}================================================================${NC}"
  echo -e "${GREEN}  DEPLOY SUCCESSFUL${NC}"
  echo -e "${GREEN}  ${PRE_SHA:0:12} → ${POST_SHA:0:12}${NC}"
  echo -e "${GREEN}  Dashboard: ${APP_URL}${NC}"
  echo -e "${GREEN}================================================================${NC}"
}

main "$@"
