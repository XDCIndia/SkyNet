# Cross-Client Consensus Fingerprint

Issue: [#429](https://github.com/XDCIndia/SkyNet/issues/429)

A consensus fingerprint is a deterministic SHA-256 digest over the block
header fields that consensus actually agrees on — parent hash, state root,
transactions root, receipts root, gas used, and optionally the validator set
and epoch. Computing it independently on every client implementation
(geth/XDC, erigon, nethermind, reth, …) and comparing the results answers
two questions at a glance:

1. **Do all clients agree on consensus state at height N?** (status)
2. **If not, which component diverged?** (per-field attribution)

Unlike the block-hash divergence detector (#33/#474), the fingerprint
excludes the block hash itself, so a mismatch can be attributed to a
specific component — a receipts-root mismatch points at execution
divergence, a state-root mismatch at state-transition divergence, a
validator-set mismatch at an epoch-transition disagreement.

## API

```
GET /api/v1/consensus/fingerprint?block=<n|latest>
```

`block` defaults to `latest`. Dashboard read requests need no API key
(same contract as `/api/v1/clients/cves`); other callers must present a
valid API key.

Response (`data`):

| Field | Meaning |
|-------|---------|
| `status` | `agreement` — all clients match; `divergence` — ≥2 distinct fingerprints; `unattested` — fewer than 2 clients responded |
| `majorityFingerprint` | fingerprint shared by the largest client group |
| `agreementRatio` | fraction of responding clients matching the majority (0–1) |
| `groups` | `[{ fingerprint, clients }]` — which clients produced which fingerprint |
| `divergentClients` | clients outside the majority group |
| `failedClients` | clients that could not be sampled |
| `fieldDivergences` | `[{ field, clients }]` — which consensus fields differ from the majority, and for whom |
| `severity` | `critical` (no clear majority / chain split, or >1 divergent client), `warning` (single divergent client), `info` |

## Configuration

| Env var | Default | Purpose |
|---------|---------|---------|
| `CONSENSUS_FINGERPRINT_CLIENTS` | unset | JSON array of `{"name","rpcUrl"}` client endpoints to sample. When unset, only the primary RPC (`lib/rpc`) is sampled and the report is always `unattested` — a single client has nothing to be cross-checked against. |

Example:

```bash
CONSENSUS_FINGERPRINT_CLIENTS='[
  {"name":"geth","rpcUrl":"http://127.0.0.1:8545"},
  {"name":"erigon","rpcUrl":"http://127.0.0.1:8547"}
]'
```

## Canonicalization rules

Two clients with identical consensus state must produce identical
fingerprints regardless of RPC formatting quirks. Before hashing, fields are
normalized: hex values lowercased and 0x-stripped, gas quantities converted
to decimal, validator lists lowercased and sorted, keys serialized in a
fixed order.

## Files

- `dashboard/lib/consensus-fingerprint.ts` — fingerprint computation,
  cross-client comparison, JSON-RPC sampling.
- `dashboard/app/api/v1/consensus/fingerprint/route.ts` — GET endpoint.
- `dashboard/__tests__/lib/consensus-fingerprint.test.ts` — unit tests for
  the canonicalization and comparison logic.
