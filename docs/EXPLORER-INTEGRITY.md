# Explorer Canonical-Head Cross-Validation + Indexed-Data Integrity Audit (Issue #683)

The freshness watchdog (#703) tells operators *how far* the public explorers
have indexed; this monitor checks *what* they indexed. An explorer can sit at
the exact chain height while following a different fork or serving
mis-indexed historical data — the failure mode where a user sees a confirmed
transaction on SkyNet's fleet view but a different (or missing) block on the
explorer.

## How it works

The `ExplorerIntegrityMonitor` background job (`lib/explorer-integrity.ts`,
wired in `services/background-jobs.ts`) runs every 10 minutes
(`EXPLORER_INTEGRITY_INTERVAL_MS`). It reuses the explorer endpoint list from
the freshness watchdog (`EXPLORER_XDCSCAN_URL`, `EXPLORER_BLOCKSSCAN_URL`,
optional API keys) and takes its canonical reference from SkyNet's RPC —
`EXPLORER_REFERENCE_RPC_URL` when set, otherwise the chain-registry RPC
(`XDC_RPC_URL`). Each cycle it:

1. Reads the reference chain tip (`eth_blockNumber`) and fetches the block at
   the confirmed head height — tip minus `EXPLORER_HEAD_CONFIRMATIONS`
   (default 12 blocks) — from the reference RPC.
2. **Canonical-head cross-validation:** fetches the same height from every
   explorer's Etherscan-compatible
   `module=proxy&action=eth_getBlockByNumber` endpoint and compares hashes.
   The latest per-explorer verdict (`match` / `mismatch` / `unreachable` /
   `unknown`) is upserted into `skynet.explorer_head_checks` (migration 187).
3. **Indexed-data integrity audit:** draws a deterministic sample of
   `EXPLORER_INTEGRITY_SAMPLE_SIZE` (default 8) block heights from a trailing
   window of `EXPLORER_INTEGRITY_WINDOW_BLOCKS` (default 900) below the
   confirmed head, re-fetches each from explorer and reference, and compares
   hash-for-hash. The run (sampled count, mismatch count, verdict, and the
   offending heights with both hashes) is appended to
   `skynet.explorer_integrity_runs` (30-day retention).

Disable it with `ENABLE_EXPLORER_INTEGRITY=false`.

When the reference RPC is unreachable the cycle records `unknown` head
checks and skips — no alerts fire on reference-side failures. Samples the
reference RPC cannot serve are dropped from the audit rather than counted
against the explorer.

## Alert rules

Alerts are deduplicated by fingerprint and auto-resolve on recovery:

| Condition | Severity | Fingerprint |
|-----------|----------|-------------|
| Explorer hash at confirmed head ≠ reference hash | critical | `explorer-head-mismatch-<explorer>` |
| Audit failures in fewer than half of samples | warning | `explorer-integrity-<explorer>` |
| Audit failures in half or more of samples | critical | `explorer-integrity-<explorer>` |

A head mismatch means the explorer is on a different fork (or mis-indexed
the head) even though its height looks healthy; an audit failure means
historical indexed data is missing or wrong. The exact heights and both
hashes are in `skynet.explorer_integrity_runs.details`.

## API

`GET /api/v1/explorers/integrity` returns the per-explorer head-check state
plus recent audit runs (`?limit=N`, default 50, max 200) and the active
configuration. Dashboard read requests need no API key (same policy as
`/api/v1/explorers`).
