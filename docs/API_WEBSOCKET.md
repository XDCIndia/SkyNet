# SkyNet WebSocket API

Realtime feed of XDC network stats for external consumers (issue #503). The
feed is served by the standalone WS server (`dashboard/ws-server.ts`) that
also powers the dashboard.

- **Endpoint:** `ws://<host>:3006` (default `WS_PORT`), or `wss://<host>/ws`
  behind the bundled nginx reverse proxy.
- **Protocol:** JSON text frames, both directions.
- **Example client:** [`examples/ws-client.mjs`](../examples/ws-client.mjs).

## Authentication

Three tiers, checked in this order:

| Tier | Credential | Channels |
| --- | --- | --- |
| Anonymous | none | `nodes`, `blocks` (public stats; node IPs masked) |
| API key | `skynet.api_keys` row with `ws:read` permission **and** a non-empty `ws_channels` ACL | exactly the key's `ws_channels` |
| Master key | `API_KEYS` env var (operator-only) | all channels |

Two ways to present a credential:

1. **Query param** — `wss://<host>/ws?api_key=xdc_...` (authenticates during
   the handshake; invalid keys are answered with an `error` frame and close
   code `1008`).
2. **Auth message** — send `{ "type": "auth", "token": "xdc_..." }` after
   connecting. On success the server replies:

```json
{ "type": "auth_success", "data": { "userId": "api-key-user", "channels": ["nodes", "blocks"] }, "timestamp": "..." }
```

Authenticating narrows the socket to the key's ACL: subscriptions outside it
are dropped and previously granted public defaults outside the ACL are
revoked.

### Provisioning a consumer key

Requires migration `109_api_key_channels` (`ws_channels` column). Keys are
generated with `lib/auth.ts` `generateApiKey()` (`xdc_` + 64 hex chars):

```sql
INSERT INTO skynet.api_keys (key, name, permissions, ws_channels)
VALUES ('xdc_<64 hex>', 'partner-example', '{ws:read}', '{nodes,blocks}');
```

`NULL`/empty `ws_channels` = no WS access (fail closed). A key without
`ws:read` (or `*`) in `permissions` is rejected even with an ACL set.

### Local development (#352)

For local development the dashboard frontend has no credential to present.
Set `WS_AUTH_REQUIRED=false` in `dashboard/.env.local` to disable WS
authentication entirely: every socket is then trusted with the full channel
set (no token, no `auth_required` greeting, no `1008` closes) and the server
logs a `ws_auth_disabled_dev_only` warning at startup. Auth remains **on by
default** — never set this variable in production.

## Frames

Every server frame is an envelope:

```json
{ "type": "<channel|ack|error|auth_required|auth_success>", "data": ..., "timestamp": "<ISO-8601>" }
```

Client → server messages:

| Message | Effect |
| --- | --- |
| `{ "type": "auth", "token": "..." }` | authenticate (see above) |
| `{ "type": "subscribe", "channels": ["nodes", ...] }` | subscribe; `"all"` expands to your allowed set |
| `{ "type": "subscribe", "channels": ["nodes","blocks"], "chainId": 51 }` | optional per-chain filter: nodes/blocks frames carry only that chain (`null`/`"all"` clears; absent leaves the current filter untouched) |
| `{ "type": "unsubscribe", "channels": [...] }` | unsubscribe |
| `{ "type": "action", "action": "..." }` | operator actions (master keys only) |

`subscribe` is answered with an `ack` (`data.subscribed` = full current set,
`data.chainId` = the active per-chain filter or `null`)
plus, for denied entries, an error frame:

```json
{ "type": "error", "data": { "code": "CHANNEL_DENIED", "message": "Channels not permitted for this credential", "denied": ["metrics"] }, "timestamp": "..." }
```

On connect and on every subscribe the server immediately sends the latest
cached frame per subscribed channel (snapshot), then live updates: `blocks`
on every new block (~2s, debounced), all channels on a 10s tick.

## Channels

### Public (anonymous allowed)

- **`nodes`** — fleet + network summary. `data: { network: [...], nodes: [...] }`.
  Each `nodes[]` entry: `name, chainId, network, ip, coinbase, clientType,
  clientVersion, blockNumber, blockHash, peers, pending, gasPrice, latencyMs,
  active, syncing, mining, uptimePercent, propagationMs, lastCommitted
  {number, round, hash}, lat, lng, country`. Anonymous sockets receive masked
  IPs; node-reported strings are untrusted — escape them before rendering.
  Each `network[]` entry: `chainId, name, nodeCount, active, syncing,
  bestBlock, avgBlockTime, avgPropagationMs, blocksFresh`.
- **`blocks`** — per-chain chart series, keyed by chain ID string.
  `data: { charts, topMiners, propagationHistogram, best, recent }`. `charts[id]`:
  `blockTime, difficulty, txCount, gasUsed, labels` (arrays, oldest first).
  `topMiners[id]`: `[{ miner, blocks }]`. `propagationHistogram[id]`:
  `[{ bucketMs, count }]`. `best[id]`: `{ number, hash, ts }`.
  `recent[id]`: the last 15 blocks, newest first —
  `[{ number, hash, miner, txCount, gasUsed, blockTs, firstSeenAt }]`.

### Private (master keys only)

`metrics`, `incidents`, `peers`, `health` — internal ops payloads, not part
of the public contract.

## Limits and lifecycle

| Control | Default | Env var |
| --- | --- | --- |
| Total connections | 500 | `WS_MAX_CONNECTIONS` |
| Connections per IP | 20 (close `1008`) | `WS_MAX_CONN_PER_IP` |
| Inbound messages per IP | 120/min (`RATE_LIMITED` error frame) | `WS_RATE_LIMIT_MESSAGES` |
| Heartbeat | ping every 30s, terminate 10s after missed pong | `WS_PING_INTERVAL_MS`, `WS_PONG_TIMEOUT_MS` |
| Idle close | 5 min without any inbound message/pong (close `1000`) | `WS_IDLE_TIMEOUT_MS` |

Per-IP accounting uses the proxy-verified client IP (`X-Real-IP`, then the
last `X-Forwarded-For` entry). Close codes: `1000` idle, `1001` server
shutdown, `1008` invalid credential / per-IP cap, `1013` server at capacity.
Clients should reconnect with exponential backoff and re-subscribe.
