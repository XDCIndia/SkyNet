# Operator Attribution & Operator-Weighted Diversity

Issue #646. Raw node counts overstate diversity when one operator runs many
nodes — this feature attributes fleet nodes to operators and computes
concentration metrics over **operators** instead of nodes.

## Components

- **Operator registry** — `skynet.operators` (migration 160): known
  operators keyed by a stable slug. Self-service registration lands
  unverified; `verified=true` is honored only for master API keys, and a
  changed contact clears verification (same rule as the masternode
  identity registry, #698).
- **Attributions with source tracking** — `skynet.operator_attributions`
  maps a node key (normalized ethstats node name) to an operator and
  records **how** the mapping was made: `manual` (via the API) or one of
  the clustering heuristics (`registration_address`, `coinbase`,
  `ip_heuristic`).
- **Clustering heuristics** (`lib/operator-attribution.ts`) — computed over
  live fleet nodes, in priority order, each node claimed once (clusters
  need ≥2 members):
  1. `registration_address` — shared masternode candidate owner (from the
     latest `masternode_snapshots` row per coinbase).
  2. `coinbase` — shared coinbase address.
  3. `ip_heuristic` — same IPv4 /24 **and** same client type **and** same
     node-name base (trailing numbering stripped, e.g. `rpc-1`/`rpc-2`).
- **Operator-weighted diversity** — HHI, Nakamoto coefficient (>1/3 of
  attributed nodes) and top-operator share computed over operator node
  counts. Manual attributions win over heuristics and propagate across a
  heuristic cluster containing the node; clusters without any manual anchor
  surface as unregistered pseudo-operators so concentration is visible
  before curation. Unattributed nodes are excluded from the concentration
  weights (unknown ownership is not independence) but reported via
  `unattributedCount`/`unattributedShare`.

## API

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/api/v1/operators` | dashboard read | List operators with attributed node counts |
| POST | `/api/v1/operators` | Bearer (`verified` = master keys only) | Register/update an operator |
| GET | `/api/v1/operators/attributions` | dashboard read | List stored attributions (with source) |
| POST | `/api/v1/operators/attributions` | Bearer | Upsert a manual attribution `{ nodeKey, operator, note? }` |
| DELETE | `/api/v1/operators/attributions` | Bearer | Remove the attribution for `{ nodeKey }` |
| GET | `/api/v1/network/operator-diversity` | dashboard read | Full report: diversity metrics + per-node attributions |

Example:

```bash
# Register an operator, then attribute a node to it
curl -X POST $DASHBOARD/api/v1/operators \
  -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"name": "ACME Hosting", "website": "https://acme.example"}'

curl -X POST $DASHBOARD/api/v1/operators/attributions \
  -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"nodeKey": "acme-1", "operator": "acme-hosting", "note": "claimed by ops"}'

curl $DASHBOARD/api/v1/network/operator-diversity
```

## Degradation

All reads/writes degrade gracefully when migration 160 has not been applied
(SQLSTATE 42P01): list endpoints answer with `persisted: false` and empty
collections, writes answer 503, and the diversity report still computes
heuristic attributions in heuristics-only mode.

## Tests

- `__tests__/lib/operator-attribution.test.ts` — heuristics, precedence,
  diversity metrics, validation (pure).
- `__tests__/lib/operator-attribution-migration.test.ts` — migration 160
  static guard.
- `__tests__/api/v1/operators.test.ts` — registry + attribution routes.
- `__tests__/api/v1/network/operator-diversity.test.ts` — report route,
  including the migration-missing degradation path.
