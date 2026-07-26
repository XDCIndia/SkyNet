# All-in-One Install (Single Container)

Issue #696 — a single Docker image for **solo masternode operators** who want
to monitor their node without running the full multi-service stack
(`docker-compose.yml` with separate Postgres, Redis, Prometheus, …).

One container bundles:

- **Dashboard** (Next.js, port `3005`)
- **WebSocket server** (live stream, port `3006`)
- **Ethstats ingestor** (port `3007`) — point your XDC/geth node at it with
  `--ethstats nodename:SECRET@host:3007`
- **Embedded PostgreSQL** — initialized on first boot, no external database
- **Node agent** (opt-in) — reports host CPU/memory/disk/network metrics

## Quick start

```bash
docker compose -f docker-compose.all-in-one.yml up -d
docker compose -f docker-compose.all-in-one.yml logs -f   # watch first-boot output
open http://localhost:3005
```

Or with plain Docker:

```bash
docker build -f deploy/all-in-one/Dockerfile -t skynet/all-in-one .
docker run -d --name skynet \
  -p 3005:3005 -p 3006:3006 -p 3007:3007 \
  -v skynet-data:/var/lib/skynet \
  skynet/all-in-one
```

On first boot the container generates an API key and an ethstats secret,
prints them to the log, and persists them in the data volume
(`/var/lib/skynet/secrets.env`). Copy them from the log output.

## Configuration (DSN-style)

Everything works with zero configuration. To override, set environment
variables — the database is configured as a single DSN:

| Variable | Default | Description |
|---|---|---|
| `SKYNET_DSN` | *(embedded)* | `postgres://user:pass@host:5432/dbname` — point at an external PostgreSQL to disable the embedded one. `DATABASE_URL` is accepted as an alias. |
| `API_KEYS` | generated | Comma-separated API keys for the REST/metrics endpoints. |
| `ETHSTATS_WS_SECRET` | generated | Pipe-delimited (`a\|b`) list of accepted node secrets for ethstats ingestion. |
| `XDCNET_NODE_ID` | *(agent off)* | Set to also run the node agent inside the container with this node ID. |
| `XDCNET_AGENT_ENDPOINT` | `http://127.0.0.1:3005/api/v1/heartbeat` | Where the agent posts heartbeats. |
| `XDCNET_AGENT_INTERVAL` | `30s` | Agent heartbeat interval. |
| `SKYNET_MIGRATE` | `1` | Set to `0` to skip running DB migrations at startup. |
| `SKYNET_DATA_DIR` | `/var/lib/skynet` | Data directory (embedded PG data + persisted secrets). Mount a volume here. |
| `PORT` / `WS_PORT` / `ETHSTATS_PORT` | `3005` / `3006` / `3007` | In-container listen ports. |

Redis is intentionally not bundled: with `REDIS_URL` unset the dashboard
falls back to in-process caching/rate-limiting, which is the sensible default
for a single node.

## Connecting your masternode

Point the node at the ingestor (secret from the first-boot log or
`ETHSTATS_WS_SECRET`):

```bash
XDC --ethstats "my-masternode:${ETHSTATS_WS_SECRET}@<host>:3007"
```

## Data, upgrades, backups

- All state lives in the `skynet-data` volume. Back it up with
  `docker run --rm -v skynet-data:/data -v $PWD:/backup alpine tar czf /backup/skynet-backup.tgz -C /data .`
- Upgrade: `docker compose -f docker-compose.all-in-one.yml build && docker compose -f docker-compose.all-in-one.yml up -d`.
  Migrations run automatically at startup (ledger-based, idempotent).

## Security notes

- The embedded PostgreSQL listens on localhost **inside the container only**;
  it is never published to the host.
- Generated secrets are stored with mode `0600` in the data volume.
- For anything beyond a single operator node (shared dashboards, alerting at
  scale, Grafana/Prometheus), use the full stack in `docker-compose.yml` —
  see [DEPLOYMENT.md](../DEPLOYMENT.md).
