# CI Pipeline

All checks live in `.github/workflows/ci.yml`. Jobs named `REQUIRED | …` block
merges and gate the Docker build + deploy; `ADVISORY | …` jobs report only.

## Required gates

| Job | What it proves |
| --- | --- |
| `migration-smoke` | All migrations apply cleanly to a fresh Postgres; `lib/db/schema.sql` matches the migrated schema (drift gate). |
| `typecheck` | No new TypeScript errors beyond the checked-in baseline (`dashboard/.tsc-baseline.txt`). |
| `a11y-axe` | Built dashboard passes `@axe-core/playwright` on the main routes (#149). |
| `bundle-budget` | No page-specific JS chunk exceeds the budget (#142). |
| `agent-integration` | A real agent can register, heartbeat, and appear in the fleet API (#420). |

Advisory: `tests` (vitest), `lighthouse-ci`.

## agent-integration (#420)

End-to-end "agent-in-the-loop" job. Dashboard internals are otherwise only
tested with mocked databases, which let the Go agent's fake zero-metrics go
unnoticed — this job closes that gap.

Flow:

1. **Start Postgres + Redis** via `docker compose -f docker-compose.dev.yml up -d --wait`
   (Postgres on host port 5433, Redis on 6379).
2. **Migrate + seed**: `npm run db:migrate`, then insert a master test API key
   (`ci_agent_integration_key`) into `skynet.api_keys` via `psql`.
3. **Build + start** the production dashboard on `localhost:3005`
   (`npm run build`, `npm start`). The dashboard runs with
   `REGISTRATION_ALLOW_PRIVATE_HOSTS=1` — the #548 SSRF escape hatch — so the
   sandbox agent may register a loopback mock-RPC host. CI-only; never set in
   production.
4. **Run the agent**: `scripts/mock-xdc-rpc.mjs` serves a deterministic XDC
   JSON-RPC endpoint (block height `12345678`, peer count `17`), and
   `scripts/sandbox-heartbeat-loop.ts` registers a node, then polls the mock
   RPC and heartbeats the values to `/api/v1/nodes/heartbeat` every 10s.
5. **Wait 60 seconds** for heartbeats to flow.
6. **Assert**: `scripts/assert-node-status.mjs` verifies that
   `GET /api/v1/nodes/{id}/status` returns exactly the mock's block height and
   peer count.

The job has no `continue-on-error` and is in the `docker` job's `needs`, so a
broken agent→dashboard pipeline blocks deploys.

### Running it locally

```bash
docker compose -f docker-compose.dev.yml up -d --wait
cd dashboard
DATABASE_URL=postgresql://skynet:devonly_change_me@localhost:5433/skynet npm run db:migrate
DATABASE_URL=postgresql://skynet:devonly_change_me@localhost:5433/skynet \
  API_KEYS=ci_agent_integration_key REGISTRATION_ALLOW_PRIVATE_HOSTS=1 npm run dev &
node ../scripts/mock-xdc-rpc.mjs &                                # repo-root scripts/
npx tsx ../scripts/sandbox-heartbeat-loop.ts &                    # registers, writes .sandbox-node-id
sleep 60
API_KEY=ci_agent_integration_key node ../scripts/assert-node-status.mjs "$(cat .sandbox-node-id)"
```
