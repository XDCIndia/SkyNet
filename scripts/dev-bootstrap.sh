#!/usr/bin/env bash
# scripts/dev-bootstrap.sh
#
# Idempotent local-dev bootstrap.
# From a fresh `git clone`, run this once and the dashboard is ready.
#
# Usage:
#   ./scripts/dev-bootstrap.sh
#
# Re-running is safe: docker containers that are already up stay up,
# already-migrated schemas are not re-migrated, existing seed data is
# left untouched.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DASHBOARD_DIR="${REPO_ROOT}/dashboard"

# Colours (only when stdout is a terminal)
if [ -t 1 ]; then
  GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RED='\033[0;31m'; NC='\033[0m'
else
  GREEN=''; YELLOW=''; RED=''; NC=''
fi

info()    { printf "${GREEN}[bootstrap]${NC} %s\n" "$*"; }
warn()    { printf "${YELLOW}[bootstrap]${NC} %s\n" "$*"; }
err_exit(){ printf "${RED}[bootstrap] ERROR:${NC} %s\n" "$*" >&2; exit 1; }

# Dev credentials — must match POSTGRES_USER / POSTGRES_PASSWORD / POSTGRES_DB
# in docker-compose.dev.yml.
DEV_DB_USER="skynet"
DEV_DB_NAME="skynet"
DEV_DB_PASSWORD="devonly_change_me"
DEV_DB_URL="postgresql://${DEV_DB_USER}:${DEV_DB_PASSWORD}@localhost:5433/${DEV_DB_NAME}"

# ---------------------------------------------------------------------------
# Step 1 — Docker is running
# ---------------------------------------------------------------------------
info "Checking Docker…"
if ! docker info >/dev/null 2>&1; then
  err_exit "Docker is not running. Start Docker Desktop (or the Docker daemon) and retry."
fi

# ---------------------------------------------------------------------------
# Step 2 — Bring up docker-compose.dev.yml in detached mode
# ---------------------------------------------------------------------------
info "Starting dev containers (postgres + redis)…"
docker compose -f "${REPO_ROOT}/docker-compose.dev.yml" up -d --remove-orphans

# ---------------------------------------------------------------------------
# Step 3 — Wait for Postgres to be ready
# ---------------------------------------------------------------------------
info "Waiting for Postgres to accept connections…"
RETRIES=30
until docker exec skynet-postgres pg_isready -U "${DEV_DB_USER}" -d "${DEV_DB_NAME}" -q 2>/dev/null || \
      pg_isready -h localhost -p 5433 -U "${DEV_DB_USER}" -d "${DEV_DB_NAME}" -q 2>/dev/null; do
  RETRIES=$((RETRIES - 1))
  if [ "$RETRIES" -le 0 ]; then
    err_exit "Postgres did not become ready in time. Check: docker logs skynet-postgres"
  fi
  sleep 1
done
info "Postgres is ready."

# ---------------------------------------------------------------------------
# Step 3b — Verify the configured password actually authenticates (#346)
# ---------------------------------------------------------------------------
# Postgres applies POSTGRES_PASSWORD only when the data volume is FIRST
# initialized. If the volume already exists (created by an older compose file,
# or with a different password), TCP connections fail with
#   password authentication failed for user "skynet"
# while `docker exec ... psql` keeps working (local sockets are
# trust-authenticated). Detect that drift here and realign the password so a
# stale volume never strands a fresh setup.
info "Verifying Postgres password authentication…"
# NOTE: the check must go through a NON-loopback address. The Postgres image
# trust-authenticates both unix sockets and 127.0.0.1 inside the container,
# so `psql -h 127.0.0.1` would pass even with a wrong password. Connecting to
# the container's own bridge IP exercises the same scram-sha-256 path that
# host (localhost:5433) and inter-container connections use.
PG_CONTAINER_IP="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' skynet-postgres)"
if ! docker exec -e PGPASSWORD="${DEV_DB_PASSWORD}" skynet-postgres \
      psql -h "${PG_CONTAINER_IP}" -U "${DEV_DB_USER}" -d "${DEV_DB_NAME}" -tAc 'select 1' >/dev/null 2>&1; then
  warn "Password auth failed — the data volume predates the current POSTGRES_PASSWORD."
  warn "Realigning the ${DEV_DB_USER} password with docker-compose.dev.yml…"
  # Local (unix-socket) connections inside the container are trust-authenticated,
  # so the password can always be reset from inside, even while TCP auth fails.
  docker exec skynet-postgres \
    psql -U "${DEV_DB_USER}" -d "${DEV_DB_NAME}" -v ON_ERROR_STOP=1 \
    -c "ALTER USER ${DEV_DB_USER} WITH PASSWORD '${DEV_DB_PASSWORD}';" >/dev/null \
    || err_exit "Could not reset the ${DEV_DB_USER} password. Recover with:
       docker compose -f docker-compose.dev.yml down -v
       ./scripts/dev-bootstrap.sh"
  docker exec -e PGPASSWORD="${DEV_DB_PASSWORD}" skynet-postgres \
    psql -h "${PG_CONTAINER_IP}" -U "${DEV_DB_USER}" -d "${DEV_DB_NAME}" -tAc 'select 1' >/dev/null 2>&1 \
    || err_exit "Password reset did not take effect. Recover with:
       docker compose -f docker-compose.dev.yml down -v
       ./scripts/dev-bootstrap.sh"
  info "Password realigned — TCP authentication now works."
fi

# ---------------------------------------------------------------------------
# Step 4 — npm install (skip if node_modules already present)
# ---------------------------------------------------------------------------
if [ ! -d "${DASHBOARD_DIR}/node_modules" ]; then
  info "Installing Node dependencies (this takes a moment the first time)…"
  npm install --prefix "${DASHBOARD_DIR}"
else
  info "node_modules present — skipping npm install."
fi

# ---------------------------------------------------------------------------
# Step 5 — Run database migrations
# ---------------------------------------------------------------------------
info "Running database migrations…"
# Prefer the consolidated npm script (`npm run db:migrate`).
# Fall back to running migrate.ts directly if the script resolves to the old
# `node scripts/migrate.js` path that Day 1 (issue #132) may not have landed yet.
# `npm run db:migrate` calls `node scripts/migrate.js` in package.json.
# If that compiled JS wrapper exists (Day 1 landed), use npm.
# Otherwise fall back to running the TypeScript source directly via tsx.
MIGRATE_JS="${DASHBOARD_DIR}/scripts/migrate.js"
TSX_MIGRATE="${DASHBOARD_DIR}/lib/db/migrate.ts"

if [ -f "${MIGRATE_JS}" ]; then
  DB_MIGRATE_CMD="npm run --prefix ${DASHBOARD_DIR} db:migrate"
elif [ -f "${TSX_MIGRATE}" ]; then
  warn "scripts/migrate.js not found; falling back to tsx lib/db/migrate.ts up"
  DB_MIGRATE_CMD="npx --prefix ${DASHBOARD_DIR} tsx ${TSX_MIGRATE} up"
else
  err_exit "No migration runner found.  Expected ${MIGRATE_JS} or ${TSX_MIGRATE}."
fi

DATABASE_URL="${DEV_DB_URL}" \
MIGRATIONS_DIR="${DASHBOARD_DIR}/migrations" \
  eval "$DB_MIGRATE_CMD" || err_exit "Database migration failed. See output above."

info "Migrations applied."

# ---------------------------------------------------------------------------
# Step 6 — Seed demo data (idempotent — skips if nodes already exist)
# ---------------------------------------------------------------------------
info "Seeding dev data…"
DATABASE_URL="${DEV_DB_URL}" \
  npx --prefix "${DASHBOARD_DIR}" tsx "${REPO_ROOT}/scripts/seed-dev.ts"

# ---------------------------------------------------------------------------
# Done — print the banner
# ---------------------------------------------------------------------------
printf "\n"
printf "${GREEN}=========================================================${NC}\n"
printf "${GREEN}  Dashboard ready.${NC}\n"
printf "\n"
printf "  1. Copy the example env file (first time only):\n"
printf "       cp ${DASHBOARD_DIR}/.env.example ${DASHBOARD_DIR}/.env.local\n"
printf "     Then open .env.local and confirm DATABASE_URL is:\n"
printf "       DATABASE_URL=${DEV_DB_URL}\n"
printf "\n"
printf "  2. Start the dashboard:\n"
printf "       cd dashboard && npm run dev\n"
printf "\n"
printf "  3. (Optional) Start the WebSocket server in a second terminal:\n"
printf "       cd dashboard && npm run ws\n"
printf "\n"
printf "  Open: http://localhost:3005\n"
printf "  Fleet page: http://localhost:3005/fleet\n"
printf "${GREEN}=========================================================${NC}\n"
printf "\n"
