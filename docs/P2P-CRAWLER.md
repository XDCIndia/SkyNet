# P2P Network Crawler (Issue #489)

XDC mainnet census via the devp2p **discv4** discovery protocol. A PM2 worker
(`skynet-p2p-crawler`) periodically probes network endpoints and records
liveness into `skynet.p2p_peers`; the dashboard exposes the results at
`/api/v1/peers/census` and the `/peers/census` page.

## What is implemented

- **Pure-TypeScript discv4 stack** (`dashboard/lib/discv4.ts`), zero new
  dependencies:
  - keccak-256 (node:crypto only ships NIST SHA-3, which is a different
    padding domain),
  - secp256k1 ECDSA signing (RFC6979, low-s) and public-key recovery,
  - RLP encode/decode with canonical-form validation,
  - discv4 packet framing `hash || signature || type || rlp(payload)`
    (ping, pong, findnode, neighbors type codes),
  - `enode://` URL parsing (including `?discport=` and bracketed IPv6).
- **Ping/pong liveness crawler** (`dashboard/lib/p2p-crawler.ts`):
  - candidate set per cycle (hard-capped, default 250):
    1. canonical XDC mainnet bootnodes (from
       [XinFin-Node bootnodes.list](https://github.com/XinFinOrg/XinFin-Node)),
    2. enodes recently reported by the SkyNet fleet (`peer_snapshots`),
    3. previously discovered peers due for re-probing;
  - sends signed version-4 pings at a capped rate (default ≈20 pkt/s) over UDP;
  - accepts a peer as live only when a **cryptographically valid pong echoes
    our ping hash**; the stored `node_id` is the public key *recovered from
    the pong signature*, never a claimed id;
  - upserts results into `skynet.p2p_peers` (migration 115) with RTT,
    consecutive-miss tracking (alive flips to false after 3 misses), and
    first/last-seen timestamps.
- **Worker** (`dashboard/p2p-crawler-worker.ts`, PM2 `skynet-p2p-crawler`)
  following the geo-enrich worker contract: fail-quiet cycles, JSON-lines
  logs, graceful shutdown. Env:
  - `P2P_CRAWL_INTERVAL_MS` (default 300000),
  - `P2P_CRAWL_MAX_CANDIDATES` (default 250),
  - `P2P_CRAWL_SEND_INTERVAL_MS` (default 50),
  - `P2P_CRAWL_PONG_WAIT_MS` (default 5000),
  - `P2P_CRAWL_LISTEN_PORT` (default 0 = ephemeral),
  - `XDC_BOOTNODES` (comma-separated enode URLs; overrides the built-in list),
  - `P2P_CRAWL_MAX_IN_FLIGHT` (default 50; pings awaiting a pong before sending pauses),
  - `P2P_CRAWL_NETWORK` (default `mainnet`; `skynet.bootnodes` network to seed from).
- **API + UI**: `GET /api/v1/peers/census` (dashboard session or API key,
  globally rate-limited, 503 with explicit message when migration 115 is
  missing) and `/peers/census` (linked from `/peers`).

## What is deliberately NOT implemented

- **findnode/neighbors DHT walking.** The packet types are defined and the
  decoder handles any valid packet, but the crawler never sends findnode.
  Reason: one pass of this roadmap item prioritized liveness proof with a
  minimal network footprint; a full recursive DHT walk needs distance-based
  bucket bookkeeping and much higher packet budgets, and should be designed
  against its own rate-limit policy.
- **RLPx TCP handshakes.** Connecting to the TCP port and completing the
  RLPx/`eth` hello exchange would yield the peer's real `client_version` from
  the wire. For now `client_version` is best-effort, correlated from
  `peer_snapshots` rows for the same endpoint. RLPx requires ECIES handshake
  support and is left for a follow-up.
- **ENR / discv5.** XDC mainnet is a discv4 network; no v5 support is needed.

## Defensive posture

- Pure protocol handshake only — the crawler sends exactly what any ordinary
  node sends when joining the network. No exploitation surface.
- Every inbound datagram is hash- and signature-verified before use; anything
  malformed or unsolicited is dropped silently.
- Node-reported strings are treated as hostile: control characters stripped,
  truncated, bound parameters only, React-escaped in the UI.
- Egress is bounded: ≤ `P2P_CRAWL_MAX_CANDIDATES` packets per cycle at
  ≈20 pkt/s, one cycle per 5 minutes by default.

## Tests

`__tests__/lib/discv4.test.ts` (keccak/secp256k1/RLP published vectors,
packet round-trips, tamper rejection) and
`__tests__/lib/p2p-crawler.test.ts` (sanitizer, loopback UDP integration with
an honest responder, an unresponsive endpoint, and a forged-pong endpoint),
plus a fake-transport test (seed order incl. `skynet.bootnodes`, in-flight cap).

## Running it in production (opt-in, #1132)

The worker is NOT part of the default pm2 fleet. `ecosystem.config.js` adds
`skynet-p2p-crawler` to `apps` only when `P2P_CRAWLER_ENABLED=true`:

```
P2P_CRAWLER_ENABLED=true npx pm2 start ecosystem.config.js --only skynet-p2p-crawler
```

Seed order each cycle: `XDC_BOOTNODES` (or the built-in XDC list), then active
`skynet.bootnodes` rows for `P2P_CRAWL_NETWORK` (migration 231), then recent
`peer_snapshots`, then known `p2p_peers` due for re-probing. Every ping is
rate-limited (`P2P_CRAWL_SEND_INTERVAL_MS`) and capped by
`P2P_CRAWL_MAX_IN_FLIGHT` and `P2P_CRAWL_MAX_CANDIDATES`. After starting, check
`SELECT count(*) FROM skynet.p2p_peers WHERE last_probed > now() - interval '1 hour'`
before relying on `/api/v1/peers/census`.
