# XDC SkyNet Observatory

The latest Observatory is the default landing page at `/`. Open `/?net=2040` for XDC Net2040. `/stats/observatory` remains a direct alias with the same query support. The existing `/stats` view remains available; its Observatory link preserves the selected chain. The Monitor sidebar and page directory also expose the monitor.

## Retained UX versions

| Route | Experience |
| --- | --- |
| `/` | Latest XDC Observatory with a compact monitoring header |
| `/old` | V1: retained home content with the existing legacy shell and theme |
| `/v2` | V2: previous default home content with the existing workspace shell |
| `/v2/alternative` | Retained glass overview previously served at `/v2` |
| `/stats` and `/old/stats` | Existing detailed stats views |

The former default home is extracted unchanged into `components/home/ClassicHomePage.tsx`. `/old` imports this frozen component directly instead of re-exporting `/`, so later landing-page changes do not replace V1. `/v2` shares the retained content without the alternate grid wrapper. Existing `/v2/*` monitoring pages retain their scoped styling and routes. Version links are available in each shell; all monitoring pages remain accessible from the latest header.

The root route and Observatory alias share the same server loader and live component. Existing `?net=`, `client`, and `country` investigations continue to work at either address.

## XDC identity and scope

The native page uses the repository’s official white XDC Network wordmark in the dark navigation rail, with its original aspect ratio. Its light/dark appearance is stored separately from V1/V2 preferences. Network and client names come from `lib/chains.ts` and `lib/clients.ts`.

- XDC Mainnet: chain 50.
- XDC Apothem: chain 51, public testnet, TXDC.
- XDC Net2040: private test chain. It is not Mainnet and this view does not assert verified consensus constants for it.

The server seeds the page through the existing anonymous, IP-masked stats payload builder. `?net=` is applied before the initial render. The client reuses `useWebSocket()` and its configured/same-origin connection. No external Site, iframe, credential workaround, new API, dependency, or database migration is required.

## Investigation

The compact 80px icon rail, search/source topbar, view headings, node drawer, and overview density follow the published Observatory Site. The native implementation retains its own measured telemetry contract. The Site is a visual reference, not a runtime dependency.

| Query | Focused view |
| --- | --- |
| no `view` or `view=overview` | Overview, canvas, focus queue, cadence, clients, block stream and six-node preview |
| `view=nodes` | Searchable, sortable node explorer with 12 rows per page |
| `view=blocks` | Cadence, measured maximum, observed stream and recent-block evidence table |
| `view=clients` | Reporting-family cards and concentration context |
| `view=attention` | Exceptions, syncing, and unmeasured/ahead evidence in separate groups |

`view=alerts` remains compatible with links from the original Site. Unknown values fall back to Overview. View, chain, client, and country navigation pushes a complete URL, so Back/Forward restores the investigation. Ordinary navigation resets transient node search/status filters; evidence shortcuts explicitly select their intended lens. Cmd/Ctrl+K opens search across views, networks, and nodes within the current scope. Dialogs restore focus, and the node inspector opens as a drawer.

Each canvas square is a reporting node. Group by network, parsed client family, or country; status highlights connect to the node table. Client/country filter chips are shareable through the URL. The focus queue follows browser-local lag/latency thresholds. Pins and local thresholds remain in this browser; this page does not send notifications or change node processes.

Select up to three table rows for comparison. Each node uses its own chain reference. Changing the network scope clears comparison selection; nodes removed from the current sample are reported before comparison. Native dialogs support Escape and restore focus. Canvas arrow keys move between nodes and Enter opens evidence. Focus mode has an Escape exit and contains keyboard traversal.

The inspector captures a snapshot, including its evaluation clock and bounded session evidence. Up to 90 actual observations per node and 2,000 node keys are held in memory. Paused views exclude newer buffered observations, including when paused before the first live frame. No pre-session history or durable retention is implied.

## Measurement contract

A connection alone is not a health measurement. Missing or disconnected frames, a node frame older than 45 seconds, missing heads, and missing/stale chain references remain unmeasured. A reference must pair a height with the timestamp of that same block and belong to the node’s own chain. Ahead-of-reference nodes are distinct from healthy nodes. Offline means an inactive node or a report at least five minutes old in a fresh feed.

Block times are converted from milliseconds to seconds at the chart boundary once. Chart gaps retain nulls and labels stay aligned. Reported nodes are a sample, not a network census or consensus voting weight. Block observation and self-reported sealing do not independently establish canonical status, quorum safety, or finality.

## Validation

The focused tests cover chain isolation, stale/missing/ahead references, offline rules, chart alignment/units, bounded observations, paused inspection cutoffs, official XDC branding, chain labels, retained home entry points, version metadata, scoped alternative styling, view parsing and focused content, and a single main landmark on the default monitor. Run the Observatory and home-experience suites plus the dashboard TypeScript check in a complete checkout. Browser verification uses the same scope and theme on both interfaces; changing live counts are not treated as screenshot fixtures. Illustrative records never seed the native monitor.

## Production release

These routes are part of the native Next.js application. The separate `chatgpt.site` preview is a design reference, not a replacement for the production API, WebSocket server, database, or `/old` route. Use the repository's existing production release process on the authenticated SkyNet server after review and CI. The current CI `Deploy to Production` step is a placeholder and does not publish to `skynet.xdcindia.com`.

After release, verify `/`, `/?net=2040`, `/old`, `/old/stats`, `/v2`, `/v2/alternative`, and `/stats/observatory?net=2040`, including live reconnection and each version link. Keep the previous production release available for rollback. No deployment is implied by opening or updating the pull request.
