# Opt-in workspace at /new

## What

Add a separate XDC-branded workspace. The default experience, `/old` views, existing API contracts, authentication and stored default-theme preference stay unchanged.

The only existing executable file changed is `dashboard/components/DashboardLayout.tsx`: an exact `/new` namespace branch lets the new workspace own its shell. `/newer` does not match. All CSS selectors are scoped through a CSS Module. The new root uses its own `skynet-new-theme` preference and scoped font variables from `next/font/local`; it reuses the existing licensed brand assets.

## Why

The overview should answer two questions quickly: what needs review, and what evidence supports it? The new order is scope and data freshness, observed metrics, a review queue, then trends and coverage. The investigation view separates evidence, a local runbook checklist, and verification. A check mark never claims recovery or runs a command.

## Native route coverage

| Route | Behavior |
| --- | --- |
| `/new` | Live overview: observed-node counts, review signals, reporting gaps, chain head, measured block intervals and node evidence. |
| `/new/nodes` | Search and review filters for current observations. Query, network and filter stay in the URL. |
| `/new/nodes/[encoded-chain-and-name]` | Evidence, local runbook checklist and verification. The identity contains the exact chain/name pair, not an invented database node ID. |
| `/new/pages` | Searchable catalog of the 73 original product routes. Overview and node-list entries open the new workspace. Other entries explicitly open the current tools; dynamic entries lead to existing entity selection. |

Current special-purpose pages retain their existing implementation and permissions. This change does not claim that all 73 page bodies were rebuilt. The existing page directory and `/old` comparison aliases remain available at their original routes. Unknown `/new` page paths return 404; a valid node route with no matching observation shows an explicit missing-node state.

## Data workflow

The server reuses `fetchAnonStatsNodesPayload` and `filterNodesPayloadForChain`. The client reuses the existing `useWebSocket` hook and its `nodes`/`blocks` channels. No sample data, new backend, data collector, score or mutation endpoint is added to the native workspace.

The server keys the workspace by the normalized selected chain. A network change therefore discards the previous socket data and arrival time. The initial snapshot is labeled as a snapshot until the first live packet arrives. Disconnected and delayed feeds retain their last values with a visible warning.

Review signals are deliberately limited: the source says the node is inactive or syncing, or an active node is behind an explicitly fresh observed head on the same chain. There is no new healthy verdict. Numeric zero and boolean false remain measured values. Missing or malformed measurements stay unmeasured. Trend gaps remain gaps, with an accessible table of observed values.

Node search uses a local draft and an explicit submit, so typing does not wait for server navigation. Node investigation keeps the origin network and filters for the return link. Tool-directory search text is cleared when opening the node workspace.

## Validation

- 12 focused Vitest checks pass: namespace boundaries, safe query handling, exact node identity, cross-chain/stale-head protection, zero/false versus missing values, immutable filters, waiting-state presentation, review priority and retained return context.
- Focused strict TypeScript check passes for the complete new client component, helpers, both tests and the current real WebSocket/chain dependencies.
- Server route and guarded DashboardLayout syntax transpilation pass.
- CSS bundling passes. Every referenced CSS Module class exists. No `:root`, global body rule or hand-written global font declaration is added.
- Full Next.js build, full repository lint/type-check/test suite and service-backed integration have not run in this partial source checkout. They remain required before merge.

## Review loop

Select a network → review a signal → inspect node evidence → use existing authorized tools → request new observations → verify the original signal.

## Summary

The native `/new` workspace adds usable live review and investigation flows while preserving the current experience. The separately hosted design preview uses clearly labeled sample data; its browser checks are not evidence that the native service-backed integration has passed.
