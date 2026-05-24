# XDC SkyNet Dashboard

Next.js app + WebSocket server that powers the XDC SkyNet fleet-management UI.

## Quick start (Docker stack)

From the repo root (`SkyNet/`):

```bash
# 1. Configure environment
cp dashboard/.env.example dashboard/.env
# Set DATABASE_URL, API_KEYS, JWT_SECRET, etc.

# 2. Start Postgres + Redis
docker compose up -d postgres redis

# 3. Apply schema (postgres entrypoint may skip migrations on re-runs)
docker exec -i skynet-postgres psql -U skynet -d skynet \
  < dashboard/lib/db/schema.sql

# 4. Install + run the dashboard
cd dashboard
npm ci
npm run dev          # http://localhost:3005
```

The WebSocket server runs separately:

```bash
npm run ws           # ws://localhost:3006
```

## Native dev (no Docker)

Requires Node 20+, Postgres 16+ on `localhost:5432`, Redis 7+ on `localhost:6379`.

```bash
createdb skynet
psql skynet < lib/db/schema.sql
npm ci
npm run dev
```

## Scripts

| Command                | What it does                              |
| ---------------------- | ----------------------------------------- |
| `npm run dev`          | Start Next.js dev server on `PORT` (3005) |
| `npm run build`        | Production build                          |
| `npm start`            | Run production build                      |
| `npm run ws`           | Start WebSocket server (`ws-server.ts`)   |
| `npm run start:all`    | Run `start.sh` (Next.js + WS together)    |
| `npm run type-check`   | `tsc --noEmit`                            |
| `npm run lint`         | `next lint`                               |
| `npm test`             | Vitest                                    |
| `npm run db:init`      | Apply `lib/db/schema.sql`                 |
| `npm run db:migrate`   | Run `scripts/migrate.js`                  |
| `npm run sdk:generate` | Regenerate `lib/sdk/api-types.ts`         |

## Required env

See `.env.example` for the full list. The dashboard validates at startup
(`lib/db-validate.ts`) and fails fast if `DATABASE_URL` is missing.

| Var              | Purpose                                            |
| ---------------- | -------------------------------------------------- |
| `DATABASE_URL`   | Postgres connection string                         |
| `REDIS_URL`      | Redis (rate limiting + cache)                      |
| `API_KEYS`       | Comma-separated master API keys                    |
| `JWT_SECRET`     | Token signing                                      |
| `PORT`           | Dashboard HTTP port (default 3005)                 |
| `WS_PORT`        | WebSocket port (default 3006)                      |
| `PROMETHEUS_URL` | Optional, used by `/api/health`                    |
| `RPC_URL`        | Optional XDC RPC for live data — `/api/health` 503 |

## Health & smoke tests

```bash
curl http://localhost:3005/api/health
curl -H "Authorization: Bearer dev-local-key-1" \
  http://localhost:3005/api/v1/fleet/status
```

`/api/health` returns 503 when Prometheus or RPC are unreachable — that's
expected in local dev unless you point those env vars at real services.

## Project layout

```
app/            Next.js App Router (UI + /api/* routes)
lib/            Shared modules (db, auth, logger, alerts, etc.)
lib/db/         schema.sql, migrations, pool client
migrations/     SQL files mounted into postgres on init
services/       Background jobs and long-running services
ws-server.ts    Standalone WebSocket server
__tests__/      Vitest suite
```

## Troubleshooting

| Symptom                                        | Cause                                                              | Fix                                                  |
| ---------------------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------- |
| `relation "skynet.*" does not exist`           | Migrations didn't run on first postgres init (file-ordering issue) | Apply `lib/db/schema.sql` manually                   |
| `Circuit breaker 'database' is OPEN`           | Dashboard started before Postgres was reachable                    | Restart `next dev` after Postgres is healthy         |
| `/api/health` returns 503                      | Prometheus / RPC env vars unset                                    | Set `PROMETHEUS_URL` and `RPC_URL`, or ignore in dev |
| `column "chain_data_size" does not exist`      | Schema drift between code and migrations                           | Apply `migrations/090_alerts_issues_and_node_columns.sql` |
