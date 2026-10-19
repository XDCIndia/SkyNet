#!/usr/bin/env bash
# XDC SkyNet — all-in-one container entrypoint (issue #696)
#
# Boots, in order:
#   1. embedded PostgreSQL (unless an external DSN is supplied)
#   2. database migrations (ledger-based runner, idempotent)
#   3. dashboard (Next.js, port 3005), background-jobs worker, WebSocket
#      server (3006), ethstats ingestor (3007), and optionally the node agent
#
# Configuration is DSN-style: set SKYNET_DSN (or DATABASE_URL) to
#   postgres://user:password@host:5432/dbname
# to use an external database. Leave it unset and an embedded PostgreSQL
# with a generated, persisted password is used — zero configuration needed.

set -euo pipefail

DATA_DIR="${SKYNET_DATA_DIR:-/var/lib/skynet}"
PGDATA="$DATA_DIR/pg"
SECRETS_FILE="$DATA_DIR/secrets.env"

PORT="${PORT:-3005}"
WS_PORT="${WS_PORT:-3006}"
ETHSTATS_PORT="${ETHSTATS_PORT:-3007}"

log() { echo "[skynet-aio] $*"; }

gen_secret() { head -c 32 /dev/urandom | od -An -vtx1 | tr -d ' \n'; }

mkdir -p "$DATA_DIR"

# Load secrets persisted from a previous boot (DB password, API keys,
# ethstats secret) so generated defaults stay stable across restarts.
if [ -f "$SECRETS_FILE" ]; then
  # shellcheck disable=SC1090
  . "$SECRETS_FILE"
fi

DSN="${SKYNET_DSN:-${DATABASE_URL:-}}"
EMBEDDED_PG=0

# ---------------------------------------------------------------------------
# Database
# ---------------------------------------------------------------------------
if [ -z "$DSN" ]; then
  EMBEDDED_PG=1
  DB_PASSWORD="${DB_PASSWORD:-$(gen_secret)}"
  DSN="postgresql://skynet:${DB_PASSWORD}@127.0.0.1:5432/skynet"

  # PostgreSQL's local socket directory — not pre-created in a bare container
  # (no OpenRC run).
  mkdir -p /run/postgresql
  chown postgres:postgres /run/postgresql

  if [ ! -s "$PGDATA/PG_VERSION" ]; then
    log "first boot: initializing embedded PostgreSQL in $PGDATA"
    mkdir -p "$PGDATA"
    chown -R postgres:postgres "$PGDATA"
    chmod 700 "$PGDATA"
    # Local socket is trust (container-local only); TCP requires the password set below.
    su-exec postgres initdb -D "$PGDATA" -U skynet \
      --auth-local=trust --auth-host=scram-sha-256 >/dev/null
    su-exec postgres pg_ctl -D "$PGDATA" -l "$PGDATA/postgres.log" -w start >/dev/null
    su-exec postgres psql -U skynet -d postgres -q \
      -c "ALTER USER skynet WITH PASSWORD '${DB_PASSWORD}';" \
      -c "CREATE DATABASE skynet OWNER skynet;"
    log "embedded PostgreSQL initialized"
  else
    log "starting embedded PostgreSQL"
    chown -R postgres:postgres "$PGDATA"
    su-exec postgres pg_ctl -D "$PGDATA" -l "$PGDATA/postgres.log" -w start >/dev/null
  fi
else
  log "using external database from SKYNET_DSN (${DSN%%://*}://…)"
fi

export DATABASE_URL="$DSN"

if [ "${SKYNET_MIGRATE:-1}" != "0" ]; then
  log "applying database migrations"
  # Warn-and-continue rather than leaving the operator with a dead container:
  # the runner is ledger-based and idempotent, so a restart after a fix
  # resumes from the failing migration.
  if ! (cd /app && ./node_modules/.bin/tsx lib/db/migrate.ts up); then
    log "WARNING: database migrations did not complete — starting anyway."
    log "  Some features may be degraded. Fix the failing migration and"
    log "  restart the container; the runner resumes where it stopped."
  fi
fi

# ---------------------------------------------------------------------------
# Generated defaults (persisted in $DATA_DIR/secrets.env)
# ---------------------------------------------------------------------------
FIRST_BOOT=0
if [ ! -f "$SECRETS_FILE" ]; then
  FIRST_BOOT=1
fi

API_KEYS="${API_KEYS:-$(gen_secret)}"
ETHSTATS_WS_SECRET="${ETHSTATS_WS_SECRET:-$(gen_secret)}"

{
  [ "$EMBEDDED_PG" = 1 ] && echo "DB_PASSWORD=${DB_PASSWORD}"
  echo "API_KEYS=${API_KEYS}"
  echo "ETHSTATS_WS_SECRET=${ETHSTATS_WS_SECRET}"
} >"$SECRETS_FILE"
chmod 600 "$SECRETS_FILE"

if [ "$FIRST_BOOT" = 1 ]; then
  log "generated credentials (persisted in $SECRETS_FILE):"
  log "  API_KEYS=${API_KEYS}"
  log "  ETHSTATS_WS_SECRET=${ETHSTATS_WS_SECRET}"
fi

export API_KEYS ETHSTATS_WS_SECRET NODE_ENV=production
# Redis is optional: unset REDIS_URL means the dashboard uses its in-process
# fallbacks for cache/rate-limiting (sensible default for a single node).

# ---------------------------------------------------------------------------
# Services
# ---------------------------------------------------------------------------
PIDS=()

shutdown() {
  log "shutting down"
  for pid in "${PIDS[@]:-}"; do
    [ -n "${pid:-}" ] && kill "$pid" 2>/dev/null || true
  done
  if [ "$EMBEDDED_PG" = 1 ]; then
    su-exec postgres pg_ctl -D "$PGDATA" stop -m fast -w >/dev/null 2>&1 || true
  fi
  exit 0
}
trap shutdown TERM INT

log "starting WebSocket server on port $WS_PORT"
(cd /app && WS_PORT="$WS_PORT" exec ./node_modules/.bin/tsx ws-server.ts) &
PIDS+=($!)

log "starting ethstats ingestor on port $ETHSTATS_PORT"
(cd /app && ETHSTATS_PORT="$ETHSTATS_PORT" exec ./node_modules/.bin/tsx ethstats-server.ts) &
PIDS+=($!)

# Background jobs are opt-in for the web process (#1095); this is their runner.
log "starting background-jobs worker"
(cd /app && RUN_BACKGROUND_JOBS=true exec ./node_modules/.bin/tsx worker.ts) &
PIDS+=($!)

log "starting dashboard on port $PORT"
(cd /app && exec ./node_modules/.bin/next start -p "$PORT") &
PIDS+=($!)

# Node agent: opt-in via XDCNET_NODE_ID (or SKYNET_AGENT=1 to default the
# node id to the container hostname). Reports to the in-container dashboard.
if [ -n "${XDCNET_NODE_ID:-}" ] || [ "${SKYNET_AGENT:-0}" = "1" ]; then
  NODE_ID="${XDCNET_NODE_ID:-$(hostname)}"
  AGENT_ENDPOINT="${XDCNET_AGENT_ENDPOINT:-http://127.0.0.1:${PORT}/api/v1/heartbeat}"
  AGENT_INTERVAL="${XDCNET_AGENT_INTERVAL:-30s}"
  log "starting node agent (node-id=$NODE_ID, endpoint=$AGENT_ENDPOINT, interval=$AGENT_INTERVAL)"
  xdcnet-agent --node-id "$NODE_ID" --endpoint "$AGENT_ENDPOINT" --interval "$AGENT_INTERVAL" &
  PIDS+=($!)
fi

log "all services up — dashboard: http://localhost:${PORT}"

# Exit (and tear everything down via the trap) when any service dies.
wait -n
log "a service exited; stopping the container"
shutdown
