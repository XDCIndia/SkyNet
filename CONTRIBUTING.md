# Contributing to XDC SkyNet

Thank you for your interest in contributing to XDC SkyNet! This document provides guidelines and instructions for contributing.

## 🚀 Getting Started

### Prerequisites

- Node.js 18+ 
- PostgreSQL 15+
- Redis 7+ (optional, for distributed rate limiting)
- npm or yarn

### Development Setup

1. **Clone the repository**
   ```bash
   git clone https://github.com/XDCIndia/SkyNet.git
   cd SkyNet/dashboard
   ```

   Or skip straight to a working setup with seeded demo data (recommended — see README "Path B"):
   ```bash
   ./scripts/dev-bootstrap.sh   # run from the repo root
   ```

2. **Install dependencies**
   ```bash
   npm install
   ```

3. **Set up environment variables**
   ```bash
   cp .env.example .env.local
   # Edit .env.local with your database credentials
   ```

4. **Initialize the database**
   ```bash
   npm run db:migrate
   ```

5. **Start the development server**
   ```bash
   npm run dev
   ```

## 🩺 Troubleshooting Development Setup

### Environment variables are not picked up by standalone scripts

Next.js loads `dashboard/.env.local` automatically, but the standalone
`tsx` scripts (`npm run ws`, `npm run db:migrate`, `npm run ethstats`,
`npm run geo-enrich`) do **not** — they only see variables already in the
shell environment. Symptoms: `DATABASE_URL is not set` errors or scripts
silently connecting to the wrong database.

Fix — export the vars, or pass the env file explicitly:

```bash
set -a && source .env.local && set +a        # export everything in .env.local
npm run ws

# or, without touching your shell (Node 20.6+):
npx tsx --env-file=.env.local ws-server.ts
```

`./scripts/dev-bootstrap.sh` and `dashboard/start.sh` set up the
environment for you; only manual script invocations need this.

### Database migration setup and troubleshooting

- Apply migrations with `npm run db:migrate` (runner: `lib/db/migrate.ts`).
  It is idempotent and replays all migrations on a fresh database.
- Check what has been applied with `npm run db:migrate:status`.
- **Do not use `npm run db:init`** — it is deprecated and intentionally
  exits with an error. Loading `schema.sql` directly bypasses the
  migrations ledger and causes `trigger already exists` errors on the next
  `db:migrate`. If a database was already poisoned this way, recover with
  `npm run db:migrate:baseline <last-applied-id>`.
- On a fresh dev database, the `skynet` schema itself is created by the
  `dev-init/` scripts when the Postgres container first boots; migrations
  create the tables.

### PostgreSQL authentication issues

- `docker-compose.dev.yml` exposes Postgres on host port **5433** (not
  5432, to avoid clashing with a locally installed Postgres). Your
  `DATABASE_URL` must match:
  `postgresql://skynet:devonly_change_me@localhost:5433/skynet`
- `password authentication failed for user "skynet"` (#346) — root causes:
  - **Stale data volume (most common).** Postgres applies
    `POSTGRES_PASSWORD` only when the volume is *first* initialized. If
    `postgres-dev-data` was created with a different password, changing the
    compose file has no effect: TCP connections fail while
    `docker exec -it skynet-postgres psql -U skynet -d skynet` still works
    (local sockets are trust-authenticated). `./scripts/dev-bootstrap.sh`
    detects this and realigns the password automatically. To fix by hand:
    ```bash
    docker exec skynet-postgres \
      psql -U skynet -d skynet \
      -c "ALTER USER skynet WITH PASSWORD 'devonly_change_me';"
    ```
    or reset the volume entirely:
    ```bash
    docker compose -f docker-compose.dev.yml down -v
    docker compose -f docker-compose.dev.yml up -d
    npm run db:migrate
    ```
  - **Wrong Postgres.** You are hitting a different server (e.g. a local
    install on 5432, or the *production* `docker-compose.yml` stack — both
    compose files name their container `skynet-postgres`, so only one can
    run at a time). Check `docker ps` and confirm port 5433 belongs to the
    dev container.
- Verify connectivity directly (forces TCP + password auth):
  ```bash
  psql "postgresql://skynet:devonly_change_me@localhost:5433/skynet" -c 'select 1'
  # or, without a local psql (must target the container IP — 127.0.0.1 and
  # unix sockets are trust-authenticated inside the container):
  docker exec -e PGPASSWORD=devonly_change_me skynet-postgres psql \
    -h "$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' skynet-postgres)" \
    -U skynet -d skynet -c 'select 1'
  ```

### WebSocket server startup requirements

The WebSocket server is a **separate process** from the Next.js dashboard:

```bash
cd dashboard && npm run ws   # listens on WS_PORT (default 3006)
```

- It requires `DATABASE_URL` to be set in the environment (see the env
  section above) and, because auth is on by default
  (`WS_AUTH_REQUIRED !== 'false'`), valid keys in `API_KEYS`.
- Running only `npm run dev` is fine for most work — the dashboard works,
  but live-update indicators in the UI stay inactive. That is expected,
  not a bug.
- `EADDRINUSE: port 3006` means an old WS process is still running; kill
  it before restarting.

### Server-only dependency restrictions in Next.js

- Modules that import `pg`, `ioredis`, or other Node-only packages must
  only be used from server code (API routes, server components, `lib/`).
  Importing them from a client component (`'use client'`) fails the build
  with `Module not found: Can't resolve 'net'` / `'tls'` errors. If you
  need the data in the browser, fetch it from an API route instead.
- `ws-server.ts`, `ethstats-server.ts`, and the other standalone `tsx`
  scripts **self-execute** and must never be imported from Next.js code.
  Shared logic lives in importable `lib/` modules (e.g.
  `lib/stats-payload.ts`, `lib/ws-acl.ts`).

### Verification checklist after setup

Run these to confirm everything is working:

```bash
cd dashboard
npm run db:migrate:status            # all migrations listed as applied
npm test -- --run                    # test suite passes
npm run type-check                   # no TypeScript errors
npm run dev                          # http://localhost:3005 loads
npm run ws                           # WS server starts on :3006 (optional)
curl http://localhost:3005/api/v1/health   # returns status "ok"
```

If you ran `dev-bootstrap.sh` with seeded data,
http://localhost:3005/fleet should show the demo fleet immediately.

## 📝 Code Style

### TypeScript

- Use TypeScript strict mode
- Prefer interfaces over types for object shapes
- Use explicit return types for functions
- Avoid `any` - use `unknown` if type is truly unknown

### Code Formatting

We use ESLint and Prettier. Run before committing:
```bash
npm run lint
npm run format
```

### File Naming

- React components: `PascalCase.tsx`
- Utilities/hooks: `camelCase.ts`
- API routes: `route.ts` (Next.js convention)
- Tests: `*.test.ts` or `*.test.tsx`

### File Size — Split When Touched, Not On a Schedule

SkyNet ships to production multiple times a day. A file's line count is not
itself a defect, and a bulk pass to shrink "long" files produces a diff that
is too large to meaningfully review while carrying zero functional benefit —
all downside, no upside. So we don't schedule file-size cleanups (see #992).

Instead, split a file **as part of** a feature/fix PR that already touches
it, when — and only when — the split has a concrete, local payoff:

- **Split when:** a single function mixes multiple, independently-testable
  responsibilities (e.g. one component renders several unrelated tabs, each
  with its own data model and handlers), or a file is a proven collision
  hotspot for concurrent work and the pieces don't actually share state.
- **Don't split for line count alone.** A long file is often fine as-is:
  - Length coming from explanatory comments recording *why* code is the way
    it is (this codebase deliberately keeps that context near the code it
    explains — don't scatter it across files to hit a number).
  - A cohesive single responsibility with many small, independent, already
    well-named functions (e.g. a job registry or an alert-engine module with
    one function per alert type) — moving each to its own file adds file
    count without reducing anything real.
  - A page already decomposed into clearly named sub-components/sections
    within the file — the boundaries that matter already exist; new files
    would just move them.
  - Generated, vendored, or fixture/snapshot content.

When you do split, keep it **behavior-preserving**: pure code motion, no
logic changes bundled in, exports either stay stable or every importer is
updated in the same commit, and the change is verified with `tsc`, lint, and
the full test suite exactly as any other PR would be.

Case in point: `app/alerts/page.tsx` (2523 lines) was split in #992 because
`AlertsPage` was a single ~1300-line function juggling six independent tabs
(active alerts, rules, channels, history, webhook deliveries, contract
watches), each with its own fetch/handlers — a real, concrete multi-
responsibility problem, not just a big number. `app/nodes/[id]/page.tsx` has
the same six-tab-god-component shape and is a good candidate for the same
treatment next time it's substantially touched — it was deliberately left
alone here to keep this PR's diff reviewable. Most of the other files that
show up on a ">1000 lines" scan (e.g. `lib/alert-engine.ts`,
`services/background-jobs.ts`, `components/stats/StatsNodeTable.tsx`) did
not meet the bar above and were left as-is.

### The Measured/Unmeasured Data Contract — Never Fabricate an Absent Value

Eight production incidents (#835, #837, #850, #852, #814, the `/alerts`
false all-clear, #882, #896) share one root cause: a table with no writer,
or a collector that's down, reads as `0` (a fabricated failure) or as a
default like `100`/`'stable'` (a fabricated success) instead of as "no data
to measure." Absent data is not the same fact as a real zero, and rendering
it as either a healthy or an unhealthy value is always wrong — the honest
answer is neither.

Two shared modules already implement this so you don't reinvent it per
endpoint:

- **`lib/measured-contract.ts`** — `combineComponents()`/`computeTrend()` for
  API responses: a component reports `score: null`, `measured: false`, and an
  `unmeasuredReason` naming the actual cause (not "unknown error") instead of
  a stand-in `0`. Unmeasured components are excluded from the overall score
  and the remaining weights renormalize back to 1 — never scored as if the
  missing component were a `0`. `status` can be `'unknown'`, not just
  green/yellow/red, when a majority of the design weight is unmeasured.
- **`lib/data-state.ts`** — the UI-facing counterpart: a `DataState` union of
  `loading` / `error` / `empty` / `unmeasured` / `ready`, so a page cannot
  construct the `unmeasured` state without a reason, and only `ready` may
  render real content.

**Canonical reference implementation**: `app/api/v1/consensus/health-score/route.ts`
(the API side) and `services/peer-mesh.ts`'s `getMeshTopology()` (the
DataState side, #1063) — read these before adding a new score/health/
analytics endpoint or a new data-driven page. If you're adding a reader for
a table that might be empty or write-less, check first whether it's a
genuine "zero rows recorded" (state: `empty`) or "no writer has ever run"
(state: `unmeasured`, with a reason) — a windowed `COUNT(*) = 0` cannot
tell the two apart on its own; an unwindowed `EXISTS (SELECT 1 FROM ...)`
check can (see `GAP_BLOCKS_EVER_RECORDED_QUERY` in the reference route).

## 🧪 Testing

### Running Tests

```bash
# Run all tests
npm test

# Run tests with coverage
npm run test:coverage

# Run tests in watch mode
npm run test:watch
```

### Writing Tests

- Place tests in `__tests__/` directories
- Use descriptive test names: `it('should return 401 when API key is invalid')`
- Mock external dependencies (database, Redis)
- Test both success and error paths

Example:
```typescript
import { describe, it, expect } from 'vitest';
import { POST } from '@/app/api/v1/nodes/register/route';
import { createAuthenticatedRequest } from '@/lib/test-utils';

describe('POST /api/v1/nodes/register', () => {
  it('should register a new node with valid data', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/register', {
      body: { name: 'test-node', host: 'https://example.com', role: 'fullnode' },
    });
    const res = await POST(req);
    expect(res.status).toBe(201);
  });
});
```

## 📦 Pull Request Process

### One issue per PR

**Every PR must close exactly one issue.** This is enforced by the `PR scope guard` CI check (see `.github/workflows/pr-scope.yml`).

- The PR body must contain a line like `Closes #123` (or `Fixes #123` / `Resolves #123`).
- The PR template puts this on the first line — keep it there.
- If you genuinely need to close sibling issues that share a surface (e.g. two tightly coupled UI fixes), list them on the same line (`Closes #123, #124`) **and** justify in the "Why this scope" section. The CI requires a real explanation, not "N/A".
- Otherwise, split into one PR per issue. Reviewable, revertable, traceable.

### Branching

1. **Create a feature branch**
   ```bash
   git checkout -b feature/your-feature-name
   ```

2. **Make your changes**
   - Write clean, documented code
   - Add tests for new functionality
   - Update documentation if needed

3. **Run checks locally**
   ```bash
   npm run lint
   npm run type-check
   npm test
   ```

4. **Commit with a descriptive message**
   ```bash
   git commit -m "feat: add node health monitoring endpoint"
   ```
   
   Follow [Conventional Commits](https://www.conventionalcommits.org/):
   - `feat:` - New feature
   - `fix:` - Bug fix
   - `docs:` - Documentation only
   - `style:` - Code style (formatting, etc.)
   - `refactor:` - Code refactoring
   - `test:` - Adding tests
   - `chore:` - Maintenance tasks

5. **Push and create a PR**
   ```bash
   git push origin feature/your-feature-name
   ```

6. **Fill out the PR template** with:
   - Description of changes
   - Related issues
   - Testing done
   - Screenshots (if UI changes)

## 🔍 Code Review

All PRs require at least one review before merging. Reviewers will check:

- Code quality and style
- Test coverage
- Documentation
- Security considerations
- Performance implications

## 🐛 Reporting Bugs

Use GitHub Issues with the bug report template. Include:

- Clear description of the bug
- Steps to reproduce
- Expected vs actual behavior
- Environment details (OS, Node version, etc.)
- Logs or error messages

## 💡 Suggesting Features

Open a GitHub Issue with the feature request template. Describe:

- The problem you're trying to solve
- Proposed solution
- Alternatives considered
- Additional context

## 📚 Documentation

- Update README.md for user-facing changes
- Add JSDoc comments to public APIs
- Update OpenAPI spec for API changes
- Include code examples where helpful

## 🔒 Security

- Never commit secrets or credentials
- Report security vulnerabilities privately to security@xdc.network
- Follow OWASP guidelines for secure coding

## 📄 License

By contributing, you agree that your contributions will be licensed under the MIT License.

---

Questions? Join our [Discord](https://discord.gg/xdc) or open a GitHub Discussion.
