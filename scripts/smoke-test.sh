#!/usr/bin/env bash
# scripts/smoke-test.sh
#
# Standalone smoke-test against a running SkyNet dashboard.
# Callable independently from CI or the operator console.
#
# Usage:
#   BASE_URL=http://127.0.0.1:3005 ./scripts/smoke-test.sh
#
# Exit codes:
#   0 — all checks passed
#   1 — one or more checks failed

set -euo pipefail

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------
BASE_URL="${BASE_URL:-http://127.0.0.1:3005}"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-60}"   # seconds to wait for /api/v1/health "ok"
HEALTH_POLL="${HEALTH_POLL:-2}"          # seconds between health polls
CURL_TIMEOUT="${CURL_TIMEOUT:-10}"       # per-request curl timeout

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

PASS=0
FAIL=0
FAILURES=()

log()  { echo "[smoke-test] $*"; }
ok()   { echo -e "${GREEN}[PASS]${NC} $*"; ((PASS++)) || true; }
fail() { echo -e "${RED}[FAIL]${NC} $*"; ((FAIL++)) || true; FAILURES+=("$*"); }
warn() { echo -e "${YELLOW}[WARN]${NC} $*"; }

# Perform a single HTTP check.
# Usage: check_endpoint <label> <url> <expected_http_codes_pipe_separated> [--json-field <field> --json-value <value>]
check_endpoint() {
  local label="$1"
  local url="$2"
  local expected_codes="$3"
  local json_field="${5:-}"
  local json_value="${7:-}"

  local http_code body
  # capture both body and http code
  body=$(curl -s --max-time "${CURL_TIMEOUT}" -w '\nHTTP_CODE:%{http_code}' "${url}" 2>/dev/null || true)
  http_code=$(echo "${body}" | grep -o 'HTTP_CODE:[0-9]*' | cut -d: -f2)
  body=$(echo "${body}" | sed '/HTTP_CODE:/d')

  if [[ -z "${http_code}" ]]; then
    fail "${label}: no response from ${url}"
    return
  fi

  # Check if http_code matches any expected code (pipe-separated)
  local matched=false
  IFS='|' read -ra codes <<< "${expected_codes}"
  for code in "${codes[@]}"; do
    if [[ "${http_code}" == "${code}" ]]; then
      matched=true
      break
    fi
  done

  if [[ "${matched}" == "false" ]]; then
    fail "${label}: expected HTTP ${expected_codes}, got ${http_code} — ${url}"
    return
  fi

  # Optional JSON field assertion
  if [[ -n "${json_field}" && -n "${json_value}" ]]; then
    if command -v jq &>/dev/null; then
      local actual
      actual=$(echo "${body}" | jq -r ".${json_field}" 2>/dev/null || echo "__jq_error__")
      if [[ "${actual}" != "${json_value}" ]]; then
        fail "${label}: JSON .${json_field} expected '${json_value}', got '${actual}'"
        return
      fi
    else
      warn "${label}: jq not available — skipping JSON field assertion for .${json_field}"
    fi
  fi

  ok "${label}: HTTP ${http_code}"
}

# ---------------------------------------------------------------------------
# Stage 1 — Wait for /api/v1/health to report "ok"
# ---------------------------------------------------------------------------
wait_for_healthy() {
  log "Waiting up to ${HEALTH_TIMEOUT}s for ${BASE_URL}/api/v1/health to report status:ok ..."
  local elapsed=0
  while (( elapsed < HEALTH_TIMEOUT )); do
    local body http_code
    body=$(curl -s --max-time "${CURL_TIMEOUT}" -w '\nHTTP_CODE:%{http_code}' \
           "${BASE_URL}/api/v1/health" 2>/dev/null || true)
    http_code=$(echo "${body}" | grep -o 'HTTP_CODE:[0-9]*' | cut -d: -f2)
    body=$(echo "${body}" | sed '/HTTP_CODE:/d')

    if [[ "${http_code}" == "200" ]] || [[ "${http_code}" == "503" ]]; then
      local status
      if command -v jq &>/dev/null; then
        status=$(echo "${body}" | jq -r '.status' 2>/dev/null || echo "unknown")
      else
        # naive grep fallback
        status=$(echo "${body}" | grep -o '"status":"[^"]*"' | head -1 | cut -d'"' -f4 || echo "unknown")
      fi

      if [[ "${status}" == "ok" ]]; then
        ok "/api/v1/health: status=ok (HTTP ${http_code})"
        return 0
      elif [[ "${status}" == "down" ]]; then
        fail "/api/v1/health: status=down — app started but DB/deps unavailable"
        return 1
      else
        log "  health status='${status}' — waiting ... (${elapsed}s elapsed)"
      fi
    else
      log "  no HTTP response yet (code='${http_code}') — waiting ... (${elapsed}s elapsed)"
    fi

    sleep "${HEALTH_POLL}"
    elapsed=$(( elapsed + HEALTH_POLL ))
  done

  fail "/api/v1/health: timed out after ${HEALTH_TIMEOUT}s — app never became healthy"
  return 1
}

# ---------------------------------------------------------------------------
# Stage 2 — Smoke the critical endpoint matrix
# ---------------------------------------------------------------------------
run_smoke_matrix() {
  log "Running smoke matrix against ${BASE_URL} ..."

  # /api/v1/fleet/status → 200
  check_endpoint \
    "/api/v1/fleet/status" \
    "${BASE_URL}/api/v1/fleet/status" \
    "200"

  # /api/v1/network/stats → 200 OR 503
  # Sprint 4 #255: degraded shape returns 503 when upstream RPC unavailable
  check_endpoint \
    "/api/v1/network/stats (200 or 503 accepted)" \
    "${BASE_URL}/api/v1/network/stats" \
    "200|503"

  # /api/v1/incidents → 200
  check_endpoint \
    "/api/v1/incidents" \
    "${BASE_URL}/api/v1/incidents" \
    "200"

  # /api/v1/nodes/undefined/database → 400
  # Sprint 3 #235: guard against literal "undefined" node id
  check_endpoint \
    "/api/v1/nodes/undefined/database (guard: 400)" \
    "${BASE_URL}/api/v1/nodes/undefined/database" \
    "400"

  # /api/v1/nodes/heartbeat POST no-auth → 401
  # Sprint 5 #270: auth must be enforced on heartbeat
  local heartbeat_code
  heartbeat_code=$(curl -s --max-time "${CURL_TIMEOUT}" \
    -o /dev/null -w '%{http_code}' \
    -X POST \
    -H 'Content-Type: application/json' \
    -d '{"nodeId":"smoke-test"}' \
    "${BASE_URL}/api/v1/nodes/heartbeat" 2>/dev/null || echo "")
  if [[ "${heartbeat_code}" == "401" ]]; then
    ok "/api/v1/nodes/heartbeat POST no-auth: HTTP 401 (auth enforced)"
    ((PASS++)) || true
  else
    fail "/api/v1/nodes/heartbeat POST no-auth: expected 401, got '${heartbeat_code}'"
    ((FAIL++)) || true
    FAILURES+=("/api/v1/nodes/heartbeat POST no-auth: expected 401, got '${heartbeat_code}'")
  fi
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
main() {
  log "Smoke test started — BASE_URL=${BASE_URL}"
  log "$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  echo "---"

  # Stage 1: health gate
  if ! wait_for_healthy; then
    echo "---"
    log "HEALTH CHECK FAILED — skipping endpoint matrix"
    echo -e "${RED}SMOKE TEST FAILED${NC} — 0 passed, 1 failed"
    exit 1
  fi

  # Stage 2: endpoint matrix
  run_smoke_matrix

  echo "---"
  log "Results: ${PASS} passed, ${FAIL} failed"

  if (( FAIL > 0 )); then
    echo -e "${RED}SMOKE TEST FAILED${NC}"
    for f in "${FAILURES[@]}"; do
      echo "  - ${f}"
    done
    exit 1
  fi

  echo -e "${GREEN}SMOKE TEST PASSED${NC} — all ${PASS} checks OK"
  exit 0
}

main "$@"
