# XDC SkyNet Dashboard

The XDC SkyNet Dashboard is a [Next.js](https://nextjs.org) application that provides fleet management, real-time network monitoring, alerting, and analytics for the XDC Network.

## Prerequisites

- Node.js 18+
- PostgreSQL 14+
- npm (or pnpm/yarn)

## Getting Started

1. Install dependencies:

```bash
npm install
```

2. Copy the example environment file and fill in the required values:

```bash
cp .env.example .env.local
```

3. Start the development server:

```bash
npm run dev
```

Open [http://localhost:3005](http://localhost:3005) with your browser.

## Available Scripts

| Script | Description |
|--------|-------------|
| `npm run dev` | Start the Next.js development server on port 3005 |
| `npm run build` | Build the application for production |
| `npm run start` | Start the production server |
| `npm run ws` | Start the standalone WebSocket server (`ws-server.ts`) |
| `npm run ethstats` | Start the ethstats-compatible ingestion server |
| `npm run geo-enrich` | Start the geo-enrichment worker |
| `npm run db:migrate` | Apply pending database migrations |
| `npm run db:migrate:status` | Show migration status |
| `npm run db:migrate:baseline <id>` | Mark migrations 001-<id> as applied (recovery only) |
| `npm run test` | Run the Vitest test suite |
| `npm run type-check` | Run TypeScript type checking |
| `npm run lint` | Run ESLint |

## Database Setup

The application uses a single migration path. On a fresh database, run:

```bash
npm run db:migrate
```

This replays all migrations from `001` onward and records them in `skynet.schema_migrations`.

### If you previously used `db:init`

`db:init` is deprecated because it loads `lib/db/schema.sql` directly and bypasses the migrations ledger. If your database has schema objects but an empty `schema_migrations` table, the migration runner will fail with instructions to baseline first:

```bash
npm run db:migrate:baseline <last-applied-id>
npm run db:migrate
```

## Standalone Servers and Environment Variables

Several services run outside Next.js and do not benefit from Next's automatic `.env.local` loading:

- `ws-server.ts` (WebSocket server)
- `ethstats-server.ts` (ethstats ingestion)
- `geo-enrich-worker.ts` (geo enrichment)
- `lib/db/migrate.ts` (migration runner)

Each of these imports `lib/load-env.ts` at the very top so that `.env.local` and `.env` are loaded before any code reads `process.env`. The precedence mirrors Next.js:

1. Real environment variables (highest precedence)
2. `.env.local`
3. `.env`

If you see an error like `DATABASE_URL environment variable is required` when running `npm run ws` or `npm run db:migrate`, ensure `DATABASE_URL` is defined in `.env.local` or exported in your shell.

## WebSocket Server

Start the WebSocket server with:

```bash
npm run ws
```

By default, the WebSocket server requires authentication. For local development you can disable authentication:

```bash
WS_AUTH_REQUIRED=false npm run ws
```

**Never set `WS_AUTH_REQUIRED=false` in production.** When disabled, every connection is trusted and receives all channels without credentials.

The server reads `DATABASE_URL` from `.env.local` automatically via `lib/load-env.ts`.

## Server-Only Dependencies

Several modules are marked with the `server-only` import and must never be imported by client components or pages:

```ts
import 'server-only';
```

Examples include direct database query modules, alert engine internals, and background job schedulers. Importing them from client code will fail the build with a clear error. Keep data-fetching logic inside Server Components, Route Handlers, or API routes.

## Troubleshooting

### `DATABASE_URL environment variable is required`

- Verify `.env.local` exists and contains `DATABASE_URL`.
- Standalone scripts load `.env.local` automatically; if the error persists, check that the file is in the `dashboard/` directory and is readable.
- Confirm the variable is not being overridden by an empty shell export.

### PostgreSQL authentication failures

- Ensure the connection string user exists and has access to the target database.
- Verify the database name and schema (`skynet`) exist.
- For local development, a connection string like `postgresql://skynet:skynet@localhost:5432/skynet` is common.

### Migration errors: "relation ... already exists"

- This usually means the database was initialized with `db:init` and the migrations ledger is empty.
- Run `npm run db:migrate:baseline <id>` with the highest migration already reflected in the schema, then run `npm run db:migrate`.

### `column n.last_heartbeat does not exist`

- Migration 125 adds `last_heartbeat` to `skynet.nodes`.
- The alert engine now falls back to `last_seen` if the column is missing, but you should still run `npm run db:migrate` to apply migration 125.

### `operator does not exist: uuid = integer`

- This happens when `skynet.alerts.rule_id` and `skynet.alert_rules.id` have different types.
- Migration 134 aligns `alerts.rule_id` with `alert_rules.id`.
- The active alerts endpoint now uses a type-safe `::text` comparison to avoid this error.

### WebSocket connections close immediately with code 1008

- The server requires a valid API key by default.
- For local development, set `WS_AUTH_REQUIRED=false` or provide a valid key from `API_KEYS`.

### Build errors about server-only modules

- Move the import out of client components/pages.
- Use a Server Component, Route Handler, or API route for database access.

## Verification Checklist

After setup, verify the following:

- [ ] `npm install` completes without errors
- [ ] `.env.local` exists with `DATABASE_URL` and `API_KEYS`
- [ ] `npm run db:migrate` applies all pending migrations
- [ ] `npm run dev` starts the dashboard on http://localhost:3005
- [ ] `npm run ws` starts the WebSocket server on the configured port (default 3006)
- [ ] `npm run test -- --run` passes
- [ ] `npm run build` completes successfully

## Learn More

- [Next.js Documentation](https://nextjs.org/docs)
- [Project API Reference](../docs/API_REFERENCE.md)
- [Project Contributing Guidelines](../CONTRIBUTING.md)
