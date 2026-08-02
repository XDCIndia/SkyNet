#!/bin/bash
# XDCNetOwn Dashboard Startup Script
# Usage: ./start.sh [dev|prod]

set -euo pipefail

MODE=${1:-prod}
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

# Initialized up front so cleanup() below can safely test them under `set -u`
# even if this script exits before the corresponding process is started.
WS_PID=""
ETHSTATS_PID=""
GEO_ENRICH_PID=""

# --- Load environment (#980) ------------------------------------------------
# The previous implementation was `export $(grep -v '^#' .env | xargs)`. The
# unquoted command substitution hands its output to the shell for word
# splitting AND pathname expansion before `export` ever sees it, so a value
# containing spaces silently split into unrelated exported names, and a value
# containing a glob character (e.g. `*`) expanded against files in this
# directory. Neither `xargs` nor `export` here ever invokes a subshell, but
# the unquoted expansion is still attacker-influenced-data-shapes-argv, which
# is the same class of bug as sourcing/eval'ing untrusted input. Fixed below
# by reading line-by-line, validating each line is a strict `KEY=VALUE` pair
# before touching it, and exporting the key/value as a single quoted string
# so nothing is ever re-split or glob-expanded.
declare -A ENV_FILE_VALS=()

parse_env_file() {
  local file="$1"
  [ -f "$file" ] || return 0
  local line_no=0 line key value
  while IFS= read -r line || [ -n "$line" ]; do
    line_no=$((line_no + 1))
    line="${line%$'\r'}"                          # tolerate CRLF env files
    [[ -z "$line" || "$line" =~ ^[[:space:]]*# ]] && continue

    if [[ ! "$line" =~ ^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
      echo "start.sh: refusing to load ${file} — malformed line ${line_no}" \
        "(expected KEY=VALUE, one assignment per line). Not executing it." >&2
      exit 1
    fi
    key="${BASH_REMATCH[1]}"
    value="${BASH_REMATCH[2]}"

    # Strip one layer of matching surrounding quotes, if present.
    if [[ "$value" == \"*\" && "$value" == *\" && ${#value} -ge 2 ]]; then
      value="${value:1:-1}"
    elif [[ "$value" == \'*\' && "$value" == *\' && ${#value} -ge 2 ]]; then
      value="${value:1:-1}"
    fi

    ENV_FILE_VALS["$key"]="$value"
  done < "$file"
}

# Precedence, highest first: real process env → .env.local → .env → the
# defaults below — matching dashboard/ecosystem.config.js (#828), so start.sh
# and pm2 never disagree about what "the environment" is. Parse .env first so
# .env.local's values win at the merge step; a value already present in the
# real process env (exported before start.sh ran) is never overwritten by
# either file.
parse_env_file .env
parse_env_file .env.local

for key in "${!ENV_FILE_VALS[@]}"; do
  if [ -z "${!key+x}" ]; then
    export "${key}=${ENV_FILE_VALS[$key]}"
  fi
done

# --- Database configuration (#980) ------------------------------------------
# There used to be a hardcoded fallback here:
#   postgresql://gateway:***@localhost:5433/xdc_gateway
# `gateway`/`xdc_gateway` is not this schema — docker-compose.yml and
# lib/env.ts both agree the real user/database is `skynet` — and the
# password segment was a literal, non-functional placeholder. Silently
# exporting an invalid connection string is worse than exporting nothing: it
# lets the script (and the schema-init step below) proceed as if configured
# while actually pointed at a database/user that does not exist. There is no
# safe universal default password, so — matching ecosystem.config.js, which
# throws rather than guess (#828) — this now fails loudly instead.
if [ -z "${DATABASE_URL:-}" ]; then
  echo "ERROR: DATABASE_URL is not set (not in the environment, .env, or .env.local)." >&2
  echo "Copy .env.example to .env and fill in your credentials, then re-run." >&2
  exit 1
fi
export RPC_URL=${RPC_URL:-http://127.0.0.1:8989}
export PROMETHEUS_URL=${PROMETHEUS_URL:-http://localhost:9090}
export WS_PORT=${WS_PORT:-3006}
export ETHSTATS_PORT=${ETHSTATS_PORT:-3007}
export PORT=${PORT:-3005}

echo "=== XDCNetOwn Dashboard ==="
echo "Mode: $MODE"
echo "Database: ${DATABASE_URL//:*@/:***@}"
echo "RPC: $RPC_URL"
echo "Dashboard Port: $PORT"
echo "WebSocket Port: $WS_PORT"
echo "Ethstats Port: $ETHSTATS_PORT"
echo ""

# Initialize database schema (ignore errors if already exists)
echo "[1/3] Initializing database schema..."
if command -v psql &> /dev/null; then
  psql "$DATABASE_URL" -f lib/db/schema.sql 2>/dev/null || echo "Schema already exists or psql not available"
else
  echo "psql not found, skipping schema initialization"
fi

# Start WebSocket server in background
echo "[2/3] Starting WebSocket server on port $WS_PORT..."
npx tsx ws-server.ts &
WS_PID=$!
echo "WebSocket PID: $WS_PID"

# Start ethstats ingestion server in background
echo "[2b/3] Starting ethstats server on port $ETHSTATS_PORT..."
npx tsx ethstats-server.ts &
ETHSTATS_PID=$!
echo "Ethstats PID: $ETHSTATS_PID"

# Start geo-enrichment worker in background
echo "[2c/3] Starting geo-enrich worker..."
npx tsx geo-enrich-worker.ts &
GEO_ENRICH_PID=$!
echo "Geo-enrich PID: $GEO_ENRICH_PID"

# Give servers time to start
sleep 2

# Cleanup function
cleanup() {
  echo ""
  echo "Shutting down..."
  if [ -n "$WS_PID" ] && kill -0 $WS_PID 2>/dev/null; then
    kill $WS_PID
    echo "Stopped WebSocket server"
  fi
  if [ -n "$ETHSTATS_PID" ] && kill -0 $ETHSTATS_PID 2>/dev/null; then
    kill $ETHSTATS_PID
    echo "Stopped ethstats server"
  fi
  if [ -n "$GEO_ENRICH_PID" ] && kill -0 $GEO_ENRICH_PID 2>/dev/null; then
    kill $GEO_ENRICH_PID
    echo "Stopped geo-enrich worker"
  fi
  exit 0
}

trap cleanup SIGINT SIGTERM

# Start Next.js
if [ "$MODE" = "dev" ]; then
  echo "[3/3] Starting Next.js (dev) on port $PORT..."
  npm run dev
else
  # #980: this used to be `npm run build 2>/dev/null || true` — stderr was
  # discarded AND `|| true` swallowed a non-zero exit, so a build that failed
  # outright (or, per #776, one that was killed mid-write and never wrote
  # .next/BUILD_ID) fell straight through into `npm start`, which then served
  # a broken or stale build with no indication anything had gone wrong. Fixed
  # to match dashboard/scripts/deploy.sh's build_and_verify(): fail loudly and
  # refuse to start rather than continue on a broken build.
  echo "[3/3] Building Next.js for production..."
  if ! npm run build; then
    echo "ERROR: npm run build failed. Refusing to start against a broken/incomplete build." >&2
    exit 1
  fi
  if [ ! -s ".next/BUILD_ID" ]; then
    echo "ERROR: .next/BUILD_ID is missing or empty after a build that reported success." >&2
    echo "This is the same failure mode fixed in dashboard/scripts/deploy.sh for #776:" >&2
    echo "a build that didn't really finish. Refusing to start." >&2
    exit 1
  fi
  echo "Build verified — BUILD_ID=$(cat .next/BUILD_ID)"
  echo "Starting Next.js on port $PORT..."
  npm start
fi

# Cleanup on exit
cleanup
