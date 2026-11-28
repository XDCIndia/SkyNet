# XDC SkyNet — Ethstats WebSocket Ingestion

XDC SkyNet accepts real-time telemetry from geth-compatible nodes via the
standard ethstats WebSocket protocol.  Nodes running `--ethstats` will appear
in the SkyNet dashboard automatically once connected.

---

## Architecture

```
geth node  --ethstats nodename:SECRET@skynet.xdcindia.com:443
                │
                │  wss:// (TLS terminated by nginx)
                ▼
         nginx (port 443)
           │
           ├── location = /api          → proxy_pass ws://127.0.0.1:3007
           │   (exact match — ethstats)
           │
           └── location /api/           → proxy_pass http://127.0.0.1:3005
               (prefix — Next.js REST API)
```

The ethstats server listens on **port 3007** (env `ETHSTATS_PORT`).
The existing `/api/` REST prefix routes are **not affected** — nginx uses an
exact-match `location = /api` block to divert only ethstats WebSocket traffic.

---

## nginx configuration snippet

Add the following **before** the existing `/api/` prefix location block in
your server block:

```nginx
# ── ethstats ingestion (exact match — must come before /api/ prefix) ──
location = /api {
    # WebSocket upgrade headers
    proxy_http_version 1.1;
    proxy_set_header Upgrade    $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host       $host;
    proxy_set_header X-Real-IP  $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;

    # Long timeout — geth holds the connection open indefinitely
    proxy_read_timeout  86400s;
    proxy_send_timeout  86400s;

    proxy_pass http://127.0.0.1:3007;
}

# ── SkyNet REST / Next.js API (prefix match) ──
location /api/ {
    proxy_pass http://127.0.0.1:3005;
    # ... rest of your existing config
}
```

---

## Environment variable

| Variable | Required | Description |
|---|---|---|
| `ETHSTATS_WS_SECRET` | **Yes** | Pipe-delimited list of accepted secrets, e.g. `secretA\|secretB`. If unset the server starts but **rejects all connections** (fail-closed). |
| `ETHSTATS_PORT` | No | Port for the ethstats server (default `3007`). |
| `ETHSTATS_MAX_CONN` | No | Max simultaneous node connections (default `200`). |
| `ETHSTATS_PING_MS` | No | Primus ping interval in ms (default `20000`). |
| `ETHSTATS_ENFORCE_KEYED_NAMES` | No | Name-squat guard (#586): when not `'0'` (the default as shipped), a shared-secret hello for a node name that holds an active per-node API key is refused (`1008 name registered — node key required`). Set to `'0'` only during the fleet migration window. |
| `ETHSTATS_DISABLE_SHARED_SECRET` | No | Full cutover switch (#586): when `'1'`, the shared secret is refused for ALL names — every reporter must hello with its per-node API key. Default off (community fleet has no keys yet, #479). |
| `ETHSTATS_PUBLIC_LOGIN` | No | Public-tier login. When not `'0'` (the default), a hello whose secret is the word `public` is accepted, so nodes started by the xone.sh installer (`--ethstats <id>:public@stats.xdcindia.com:443`) can report without a shared secret. `public` is not a credential: it is refused (`1008 name registered — node key required`) for any name that holds an active per-node key, whatever `ETHSTATS_ENFORCE_KEYED_NAMES` says, and it fails closed if the key lookup errors. It is independent of `ETHSTATS_WS_SECRET` and of `ETHSTATS_DISABLE_SHARED_SECRET`. Logged as `auth_mode: public`. |

## Per-node keyed hello (recommended)

Since #585 a node can authenticate with **its own API key** (the
`skynet.api_keys.key` minted by `/api/v1/nodes/identify` or
`/api/v1/nodes/register`) instead of the shared fleet secret:

```
--ethstats nodename:NODE_API_KEY@skynet.xdcindia.com:443
```

The key is bound to the `nodename` AND the reported chain — node A's key
cannot report as node B or on another chain. Every hello is logged with
`auth_mode: shared|keyed`; a shared-secret hello for a name that already
holds a key emits an `ethstats_shared_on_keyed_name` warn log — **that log
is the migration checklist**: once it goes quiet, remove
`ETHSTATS_ENFORCE_KEYED_NAMES=0` (if set) from `dashboard/.env.local` and
`pm2 restart skynet-ethstats --update-env` to enforce the squat guard.

Two operational notes:

- **Key rotation**: the squat guard counts only `is_active` keys.
  Deactivating a key flips its name back to shared-secret-accepted — mint
  the replacement key and switch the node over BEFORE deactivating the old
  one.
- **Trust root**: a keyed hello is only as trustworthy as the registration
  that minted the key. `/api/v1/nodes/identify` registration for NEW
  (name, chain) pairs is unauthenticated by design (fleet onboarding), so
  register your node's name on every chain it reports on BEFORE an
  impersonator can squat the pair — existing pairs are protected by the
  fingerprint + peer-IP binding (#534).

Set `ETHSTATS_WS_SECRET` in `dashboard/.env.local` (gitignored) alongside the
other secrets.  PM2 inherits the shell environment, so `set -a; source .env.local; set +a`
before starting.

---

## Connecting an XDC geth / GP5 node

Add the following flag to the node's start command:

```
--ethstats nodename:SECRET@skynet.xdcindia.com:443
```

Where:
- **nodename** — a unique, human-readable name for this node (e.g. `xdc-mainnet-sg1`).  This becomes the node's `name` in the SkyNet database and dashboard.
- **SECRET** — any one of the pipe-delimited secrets in `ETHSTATS_WS_SECRET`.
- **skynet.xdcindia.com:443** — the SkyNet host; TLS is handled by nginx.

Example:

```sh
geth \
  --datadir /data/xdc \
  --networkid 50 \
  --ethstats "xdc-mainnet-sg1:my_super_secret@skynet.xdcindia.com:443" \
  ...
```

The node will dial `wss://skynet.xdcindia.com:443/api`, then fall back to
`ws://` if the secure handshake fails.  Once the handshake succeeds the node
sends telemetry every ~15 seconds and the data appears immediately in
`/api/v1/nodes`.

---

## What data is ingested

| Ethstats event | Fields stored |
|---|---|
| `hello` | name, chain_id, network, client_version, client_type, coinbase |
| `block` | block_height, block_hash, coinbase (miner) |
| `stats` | peer_count, is_syncing, status, last_seen, mining, uptime |
| `pending` | tx_pool_pending (node_metrics) |
| `latency` | rpc_latency_ms (node_metrics) |
| `history` | newest block only (index 0) |

---

## Starting the server

**PM2 (production):**
```sh
cd dashboard
set -a; source .env.local; set +a
npx pm2 start ecosystem.config.js
# All three processes start: skynet-dashboard, skynet-ws, skynet-ethstats
```

**npm script:**
```sh
cd dashboard
npm run ethstats
```

**start.sh:**
```sh
cd dashboard
./start.sh
```

**Docker Compose:**
```sh
# Set the accepted node secrets first
export ETHSTATS_WS_SECRET='secretA|secretB'
docker-compose up -d ethstats
# The ethstats service exposes port 3007 and shares the skynet postgres database.
```

**Smoke test (no database required):**
```sh
cd dashboard
DATABASE_URL=postgresql://... ETHSTATS_WS_SECRET='s3cret-a' npm run ethstats &
node scripts/ethstats-smoke.mjs   # simulates a geth --ethstats client
```
