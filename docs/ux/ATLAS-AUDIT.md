# SkyNet Atlas audit · 13 December 2026

Scope covers the seven public Atlas views in PR #1311. The production database, operator administration and historical bug backlog are outside the verified set.

## Findings and changes

| Finding | Change | Verification |
| --- | --- | --- |
| The Atlas page requested node, network rollup and managed-node data, then discarded the latter two. Either unrelated failure hid the node list. | Read the capped node view once and keep the shared anonymous mapper and field allowlist. | Assert one query, masked output, and distinct failed and empty states. |
| The old badge tested only chain 701522068 and displayed X for every other chain. Ethereum chain 708091750 was a counterexample. | Read the symbol from the chain registry. Unknown symbols receive a neutral initial. | XDC, TXDC, ETH and missing symbol cases |
| The client detail page counted every family twice and filtered all nodes for each family. | Remove the duplicate panel and group once. Reuse the same function for the network list. | Compare the counts with filtered node rows for each generated fleet. |
| A real family called Other could be confused with the remainder group. | Remove the remainder bucket. Keep each family selectable, including unknown clients. | Generated fleets contain both Other and Unknown. |
| Changing network discarded the client selection. | Carry the client parameter to the new scope. | 29 xOne Rust nodes across the preview and 5 in PQ Devnet 1. |
| Chart changes recreated the table and globe. | Replace the chart only. Reuse the projection during a second snapshot render. | Switch metric, then change block window in the preview. |
| An empty search lowercased every field on every row. | Skip field serialization for an empty query and normalize the query once. | Exercise unfiltered and filtered node tables. |
| A route test assumed the home page and Observatory were the same function even after adding Atlas. | Assert that investigation links still use the original loader and preserve parameters. Cover classic and attention links. | Run the repository home-experiences suite in CI. |

## Invariants

For a fleet of length zero the count map is empty. For each additional node the grouping loop increments exactly one entry by one. By induction the sum of counts equals the fleet size. For any family, the same step adds one to its count exactly when its equality predicate matches. This argument assumes stable primitive family labels during the loop.

Inactive nodes are classified before syncing nodes. The other two cases partition active nodes by the syncing flag. Their sum equals the online total. An interval requires consecutive descending heights, two valid timestamps and nonnegative elapsed time. Gaps have no measured duration. These are bounded tests and short arguments for specified functions, not a machine-checked proof of the product.

## Measurement

Node 24, synthetic fleets cycling through 11 family labels. Median of 15 alternating batches of 100 calls after warmup. Before includes the previous repeated per-family scans and the second map aggregation. After includes one sorted count map. Times in milliseconds per aggregation.

| Fleet size | Before | After | Ratio |
| ---: | ---: | ---: | ---: |
| 68 | 0.01799 | 0.00407 | 4.43× |
| 1,000 | 0.20557 | 0.04781 | 4.30× |
| 10,000 | 2.00832 | 0.43563 | 4.61× |

No browser, API or database speedup is inferred. The next performance decision needs real device measurements for the node list, initial paint and API latency.

## Asset sources

- XDC uses the existing dashboard public/xdc-logo.png. The existing clientMarkImage registry supplies Geth, Erigon, Reth and Nethermind.
- Besu uses the path and teal fill from dashboard/components/clients/BesuMark.tsx, originally from Hyperledger Besu. The static shadow DOM uses an SVG asset without a React mount per cell.
- xOne variants use [the xOne site favicon](https://github.com/xOneSH/xOne.Sh/blob/main/public/favicon.svg) and retain the client language in text.
- Ethereum uses the [Simple Icons Ethereum mark](https://github.com/simple-icons/simple-icons/blob/develop/icons/ethereum.svg).
- Icons are decorative. Adjacent text identifies every client. The globe does not represent measured geography.

## Release gates

Keep the PR in draft until the production build, database smoke test, accessibility checks, and repository suites pass. Check anonymous snapshots and scoped block, upgrade and PQ endpoints in staging. Preserve Classic view for comparisons, live monitoring and deeper investigations.
