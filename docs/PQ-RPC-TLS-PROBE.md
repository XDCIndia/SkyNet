# rpc_tls active probe (PQ status panel)

The PQ status panel (`/api/v1/chain/pq-status`) used to show `rpc_tls` as `Unknown / declared` because nothing could be read over the public RPC. A separate probe worker now measures it.

## What it measures

Per target, every `PQ_PROBE_INTERVAL_MS` (default 5 min), from one vantage (`PQ_PROBE_REGION`):

| Step | Client offers | Records |
|---|---|---|
| A | TLS 1.3, groups `X25519MLKEM768:X25519` | negotiated group, protocol, cipher, certificate key type and expiry |
| B | TLS 1.3, group `X25519` only | whether classical-only clients are accepted or refused |
| C | on the A session: `POST eth_chainId` | HTTP status and the termination fingerprint (`server`, `via`, `cf-ray`) |
| Self-test | in-process loopback TLS server offering `X25519MLKEM768` | proves this runtime can offer and report the hybrid group |

## How the row is classified

- **PQ**: step A negotiated the hybrid group.
- **Classical**: the self-test passed, the handshake completed, and the group is not hybrid.
- **Unknown**: DNS, TCP or TLS failure, timeout, a runtime that cannot offer the hybrid group (the self-test failed: Node 22 and `node:20-alpine` ship OpenSSL 3.0), no stored result in the last hour, or a last result older than 15 minutes. A failed or stale probe is never read as Classical.

With several targets the row is Classical if any fresh probe is classical, otherwise Unknown if any target is failed or stale, otherwise PQ.

## What the label means

The row is labelled **proxy-terminated: PQ key exchange, classical certificate**. The probe sees what a client sees at the public endpoint. It cannot prove who terminates TLS, so `scope` is `cdn-edge` (a `cf-ray` or `server: cloudflare` header), `edge-proxy` (a `via` or `server` header naming Caddy, nginx and so on) or `unknown`; it is never `node`. It does not cover the node-to-proxy hop, a CDN-to-origin leg, or certificate authentication (the certificate is classical). The same limits are listed in the badge's "not covered" text.

## Running it (code and config only here; deployment is a separate step)

- Node 24 or newer. The PM2 app `skynet-pqprobe` is opt-in and runs `tsx` under the Node binary in `PQ_PROBE_NODE`; the other apps keep their Node.
- `PQ_PROBE_ENABLED=true PQ_PROBE_NODE=/path/to/node24 npx pm2 start ecosystem.config.js --only skynet-pqprobe`
- Targets: the chain's RPC URL (`XDC_QNET5051_RPC_URL` for chain 5051, label `rpc`) plus `PQ_TLS_TARGETS=chainId:label=https://host[:port][/path],...` (for example the CDN-fronted name). https only. No host name belongs in the repository.
- The self-test needs the `openssl` binary to create a throwaway loopback certificate.
- Results go to `skynet.pq_probe_results` (migration 306); the worker deletes rows older than 7 days after each run. The web process never opens probe connections: `pq-status` reads the latest row per target and region.
- The probe opens no listening port apart from the loopback self-test server.

Stored results hold the classified outcome only (group, protocol, cipher, certificate key type and expiry, scope, terminator product name, an error code on failure). They never hold a host name, an IP or an error message.
