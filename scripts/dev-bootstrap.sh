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

# ---------------------------------------------------------------------------
# Step 1 â€” Docker is running
# ---------------------------------------------------------------------------
info "Checking Dockerâ€¦"
if ! docker info >/dev/null 2>&1; then
  err_exit "Docker is not running. Start Docker Desktop (or the Docker daemon) and retry."
fi

# ---------------------------------------------------------------------------
# Step 2 â€” Bring up docker-compose.dev.yml in detached mode
# ---------------------------------------------------------------------------
info "Starting dev containers (postgres + redis)â€¦"
docker compose -f "${REPO_ROOT}/docker-compose.dev.yml" up -d --remove-orphans

# ---------------------------------------------------------------------------
# Step 3 â€” Wait for Postgres to be ready
# ---------------------------------------------------------------------------
info "Waiting for Postgres to accept connectionsâ€¦"
RETRIES=30
until docker exec skynet-postgres pg_isready -U skynet -d skynet -q 2>/dev/null || \
      pg_isready -h localhost -p 5433 -U skynet -d skynet -q 2>/dev/null; do
  RETRIES=$((RETRIES - 1))
  if [ "$RETRIES" -le 0 ]; then
    err_exit "Postgres did not become ready in time. Check: docker logs skynet-postgres"
  fi
  sleep 1
done
info "Postgres is ready."

# ---------------------------------------------------------------------------
# Step 4 â€” npm install (skip if node_modules already present)
# ---------------------------------------------------------------------------
if [ ! -d "${DASHBOARD_DIR}/node_modules" ]; then
  info "Installing Node dependencies (this takes a moment the first time)â€¦"
  npm install --prefix "${DASHBOARD_DIR}"
else
  info "node_modules present â€” skipping npm install."
fi

# ---------------------------------------------------------------------------
# Step 5 â€” Run database migrations
# ---------------------------------------------------------------------------
info "Running database migrationsâ€¦"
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

DATABASE_URL="postgresql://skynet:devonly_change_me@localhost:5433/skynet" \
MIGRATIONS_DIR="${DASHBOARD_DIR}/migrations" \
  eval "$DB_MIGRATE_CMD" || err_exit "Database migration failed. See output above."

info "Migrations applied."

# ---------------------------------------------------------------------------
# Step 6 â€” Seed demo data (idempotent â€” skips if nodes already exist)
# ---------------------------------------------------------------------------
info "Seeding dev dataâ€¦"
DATABASE_URL="postgresql://skynet:devonly_change_me@localhost:5433/skynet" \
  npx --prefix "${DASHBOARD_DIR}" tsx "${REPO_ROOT}/scripts/seed-dev.ts"

# ---------------------------------------------------------------------------
# Done â€” print the banner
# ---------------------------------------------------------------------------
printf "\n"
printf "${GREEN}=========================================================${NC}\n"
printf "${GREEN}  Dashboard ready.${NC}\n"
printf "\n"
printf "  1. Copy the example env file (first time only):\n"
printf "       cp ${DASHBOARD_DIR}/.env.example ${DASHBOARD_DIR}/.env.local\n"
printf "     Then open .env.local and confirm DATABASE_URL is:\n"
printf "       DATABASE_URL=postgresql://skynet:devonly_change_me@localhost:5433/skynet\n"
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
