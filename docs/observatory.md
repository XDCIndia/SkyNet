# XDC SkyNet Observatory

Open `/stats/observatory` for the reporting fleet or `/stats/observatory?net=2040` for XDC Net2040. The existing `/stats` view remains available; its Observatory link preserves the selected chain. The Monitor sidebar and page directory also expose the new route.

## XDC identity and scope

The native page uses the repository’s official XDC Network logo assets, with separate light/dark variants and their original aspect ratio. Network and client names come from `lib/chains.ts` and `lib/clients.ts`.

- XDC Mainnet: chain 50.
- XDC Apothem: chain 51, public testnet, TXDC.
- XDC Net2040: private test chain. It is not Mainnet and this view does not assert verified consensus constants for it.

The server seeds the page through the existing anonymous, IP-masked stats payload builder. `?net=` is applied before the initial render. The client reuses `useWebSocket()` and its configured/same-origin connection. No external Site, iframe, credential workaround, new API, dependency, or database migration is required.

## Investigation

Each canvas square is a reporting node. Group by network, parsed client family, or country; status highlights connect to the node table. Client/country filter chips are shareable through the URL. The focus queue follows browser-local lag/latency thresholds. Pins and local thresholds remain in this browser; this page does not send notifications or change node processes.

Select up to three table rows for comparison. Each node uses its own chain reference. Changing the network scope clears comparison selection; nodes removed from the current sample are reported before comparison. Native dialogs support Escape and restore focus. Canvas arrow keys move between nodes and Enter opens evidence. Focus mode has an Escape exit and contains keyboard traversal.

The inspector captures a snapshot, including its evaluation clock and bounded session evidence. Up to 90 actual observations per node and 2,000 node keys are held in memory. Paused views exclude newer buffered observations, including when paused before the first live frame. No pre-session history or durable retention is implied.

## Measurement contract

A connection alone is not a health measurement. Missing or disconnected frames, a node frame older than 45 seconds, missing heads, and missing/stale chain references remain unmeasured. A reference must pair a height with the timestamp of that same block and belong to the node’s own chain. Ahead-of-reference nodes are distinct from healthy nodes. Offline means an inactive node or a report at least five minutes old in a fresh feed.

Block times are converted from milliseconds to seconds at the chart boundary once. Chart gaps retain nulls and labels stay aligned. Reported nodes are a sample, not a network census or consensus voting weight. Block observation and self-reported sealing do not independently establish canonical status, quorum safety, or finality.

## Validation

The focused tests cover chain isolation, stale/missing/ahead references, offline rules, chart alignment/units, bounded observations, paused inspection cutoffs, official XDC branding and chain labels. Run the two Observatory Vitest suites and the dashboard TypeScript check in a complete checkout. The integration reuses the root dashboard shell rather than creating a second main landmark.
