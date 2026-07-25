# XDCStats → SkyNet Ethstats Migration Runbook

Operator runbook for repointing geth/XDC nodes from the legacy XDCStats
server (eth-netstats fork, stats.xdcindia.com) to SkyNet's built-in ethstats
ingestion.  Read [`ETHSTATS.md`](ETHSTATS.md) first — it covers the server
architecture, the nginx `location = /api` proxy snippet, and the
`ETHSTATS_*` environment variables; this runbook does not repeat them.

Migration phases:

- **Phase A — internal wiring**: SkyNet ingestion is deployed and verified
  while all nodes keep reporting to the legacy server.
- **Phase B — canary dual-run**: 2–3 nodes are repointed to SkyNet; the rest
  stay on the legacy server.
- **Phase C — full cutover**: all nodes repointed, legacy server retired
  after a grace window.

---

## 1. Prerequisites

All of the following must be true before repointing the first node:

- [ ] **SkyNet stack running** — all three PM2 processes online:
  `skynet-dashboard` (3005), `skynet-ws` (3006), `skynet-ethstats` (3007).

  ```sh
  pm2 status
  pm2 logs skynet-ethstats --lines 20   # expect ethstats_server_started
  ```

- [ ] **DB migrations applied** — from `dashboard/`:

  ```sh
  cd dashboard
  npm run db:migrate
  ```

- [ ] **TLS-terminating reverse proxy in front of port 3007** — apply the
  nginx `location = /api` exact-match snippet from
  [`ETHSTATS.md`](ETHSTATS.md#nginx-configuration-snippet) **before** the
  existing `/api/` prefix block, then reload nginx.
- [ ] **Port 3007 firewalled to localhost** — the ethstats server must only
  be reachable through the proxy (`wss` on 443).  Raw `ws` exposed on a
  public port is not acceptable:

  ```sh
  # From an external host, this must fail:
  nc -zv <skynet-host> 3007
  ```

- [ ] **Rotated `ETHSTATS_WS_SECRET`** — the old shared secret from the
  legacy server is considered compromised; do **not** reuse it.  Rotation is
  free here because the `--ethstats` flag on every node is being edited
  anyway.  Generate a fresh secret, add it to the pipe-delimited
  `ETHSTATS_WS_SECRET` in `dashboard/.env.local` (gitignored — never commit
  it), and restart:

  ```sh
  cd dashboard
  set -a; source .env.local; set +a
  pm2 restart skynet-ethstats --update-env
  ```

---

## 2. Repointing a node

On the node, edit the geth/XDC start command:

```
--ethstats <name>:<NEW_SECRET>@<skynet-host>:443
```

- `<name>` — unique node name (see duplicate-name note in
  [Troubleshooting](#6-troubleshooting)).
- `<NEW_SECRET>` — the **rotated** secret from step 1, not the legacy one.
- `@<skynet-host>:443` — `wss` through the nginx proxy.  Use
  `@<skynet-host>:3007` only for direct `ws` inside a trusted private
  network.

Then restart the node (systemd example):

```sh
sudo systemctl restart xdc-node
```

### Verify (should take ~30 s)

1. **Server log** — an `ethstats_hello` entry with the node's name:

   ```sh
   pm2 logs skynet-ethstats --lines 50 | grep ethstats_hello
   ```

2. **API** — the node appears in the node list with a fresh `last_seen`:

   ```sh
   curl -s https://<skynet-host>/api/v1/nodes | jq '.[] | select(.name=="<name>")'
   ```

3. **Dashboard** — the node shows up in the SkyNet nodes view (`/nodes`).

If all three check out, the node is migrated.  Nodes push telemetry every
~15 s, so give each check up to ~30 s before investigating.

---

## 3. Phase B — dual-run canary window

Repoint a canary subset of **2–3 nodes** first (pick low-risk, well-connected
nodes).  All remaining nodes keep feeding the legacy server — both systems
run in parallel during this window; nothing on the legacy side changes.

Watch the canaries for at least **24–48 h**:

- [ ] Block height advancing in step with the network (compare against a
  node still on the legacy server or a public explorer).
- [ ] Peer count, RPC latency, and uptime look sane in
  `/api/v1/nodes` / the dashboard — no flapping or gaps.
- [ ] **Reconnect behaviour**: deliberately restart one canary node and
  confirm it re-appears in SkyNet within ~30 s (same checks as step 2).
- [ ] No recurring `ethstats_auth_fail` or `ethstats_db_error` in
  `pm2 logs skynet-ethstats`.

Only proceed to Phase C once the canaries are clean.

---

## 4. Phase C — full cutover and legacy retirement

1. **Repoint the remaining nodes** using the procedure in step 2, in
   whatever batches suit your fleet.  Verification is the same per node.
2. **Grace window (~2 weeks)**: keep the legacy server up **read-only** so
   historical dashboards remain reachable while SkyNet proves out.
3. **Retirement checklist** (after the grace window):
   - [ ] Stop and disable the legacy XDCStats process/service.
   - [ ] **DNS**: decide the fate of `stats.xdcindia.com` — repoint it to
     the SkyNet dashboard or retire the record deliberately; do not leave it
     dangling at a dead host.
   - [ ] **Archive the old repo** (GitHub "Archive repository") and push a
     final tag (e.g. `final-ethstats`) so the last state is recoverable.
     **Do not delete the repository.**
   - [ ] Remove the legacy secret from any secret stores/runbooks; the
     rotated SkyNet secret is the only one in service.

---

## 5. Rollback

Rollback is per-node and trivial: revert the single `--ethstats` flag to
the legacy server value and restart the node.

```
--ethstats <name>:<OLD_SECRET>@stats.xdcindia.com:443
```

No SkyNet-side rollback or data migration is needed — everything SkyNet
does is additive (new table rows keyed by node name).  A node can move back
and forth any number of times.

---

## 6. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `ethstats_auth_fail` in logs; node gets closed with code **1008** | Wrong or old (legacy) secret | Use the rotated `ETHSTATS_WS_SECRET`; confirm PM2 picked it up (`pm2 restart skynet-ethstats --update-env`) |
| Node can't connect through the proxy at all | nginx routing / WebSocket upgrade | Confirm `location = /api` (exact match) sits **before** the `/api/` prefix block and carries the `Upgrade`/`Connection` headers — see the snippet in [`ETHSTATS.md`](ETHSTATS.md#nginx-configuration-snippet); `nginx -t && systemctl reload nginx` |
| Node connects (`ethstats_hello` logged) but no data in dashboard/API | Database unreachable | Check for `ethstats_db_error` in `pm2 logs skynet-ethstats`; verify `DATABASE_URL` is set in `dashboard/.env.local` and reachable from the server |
| Two nodes overwrite each other / one keeps disappearing | Duplicate node names | Nodes upsert by `name` — every node needs a unique name in its `--ethstats` flag (e.g. `xdc-mainnet-sg1`, `xdc-mainnet-eu2`) |
| Nothing at all in `pm2 logs skynet-ethstats` | Traffic never reaching the server | Check the proxy, TLS cert, and that port 3007 is listening on localhost: `ss -ltn \| grep 3007` |

Useful log lines (all JSON, `service: skynet-ethstats`):

| Event | Meaning |
|---|---|
| `ethstats_hello` | Node authenticated and registered |
| `ethstats_auth_fail` | Bad secret — connection closed 1008 |
| `ethstats_db_error` | Postgres write failed |
| `ethstats_conn_cap` | Connection rejected — `ETHSTATS_MAX_CONN` reached |

---

## Related documents

- [`ETHSTATS.md`](ETHSTATS.md) — server architecture, nginx snippet, env vars, data model
- [`../ecosystem.config.js`](../ecosystem.config.js) — PM2 process definitions
