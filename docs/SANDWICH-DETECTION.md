# Sandwich-Attack Heuristic Detection (Issue #744)

SkyNet scans trailing blocks on XDC mainnet/apothem for Uniswap-V2-style
router swap calldata and flags the classic MEV sandwich pattern inside a
single block:

```
frontrun  attacker swaps in direction D of a token pair
victim    a different sender swaps in the SAME direction D
backrun   the SAME attacker swaps in the OPPOSITE direction
```

Detection is heuristic: calldata reveals the swap path and direction but not
executed amounts (that would require receipts/traces), so every finding
carries a 0–100 confidence score instead of a binary verdict.

## How it works

`lib/sandwich-detector.ts` fetches the trailing `SANDWICH_SCAN_BLOCKS`
blocks (default 10) with full transactions via `eth_getBlockByNumber`,
decodes router swap calldata (`swapExactTokensForTokens`,
`swapExactETHForTokens`, `swapExactTokensForETH` and their
fee-on-transfer / exact-output variants), groups swaps by unordered token
pair, and looks for the bracket pattern above. Each candidate is scored:

| Signal                                            | Points |
|---------------------------------------------------|--------|
| Structural bracket (same pair, attacker legs both sides) | +50 |
| Frontrun gas price ≥ victim gas price (priority bidding) | +20 |
| Backrun gas price ≤ victim gas price              | +10    |
| Exclusive bracket (no other same-pair swap between the legs) | +20 |

Findings at or above `SANDWICH_MIN_CONFIDENCE` (default 60) are persisted to
`skynet.sandwich_attacks` (migration 175) and delivered as alerts through
the standard alert-delivery stage (`dex_sandwich_attack`); confidence ≥ 80
(`SANDWICH_CRITICAL_CONFIDENCE`) is `critical`, otherwise `warning`. Inserts
are idempotent via a unique key on
`(block_number, frontrun_tx_hash, victim_tx_hash, backrun_tx_hash)`, so
rescans never double-report.

## Watched routers

By default any transaction carrying a recognized router swap selector is a
candidate, regardless of the target contract. Set
`SANDWICH_WATCHED_ROUTERS` (comma-separated `0x`/`xdc` addresses) to
restrict detection to specific DEX routers — recommended once the operators'
watch list of XDC DEX deployments is known, to cut noise from lookalike
contracts.

## API

```
GET /api/v1/security/sandwich-attacks
```

Query params: `page`, `limit` (≤100), `address` (matches attacker OR
victim), `minConfidence` (0–100), `sinceBlock`, `network`
(`mainnet|apothem`, default mainnet), `scan=0` to serve recorded findings
without running a detection scan.

The response includes a 24h summary (`attacksLast24h`,
`criticalLast24h`, `distinctAttackersLast24h`, `totalAttacks`), scan
metadata (`scanned`, `scannedBlocks`, `swapsObserved`, `newEvents`) and
pagination. When migration 175 has not been applied the endpoint degrades
to scan-only data with `persisted: false`.

## Caveats

- Heuristics produce evidence, not proof. Legitimate market-making and
  arbitrage can resemble the bracket pattern — treat low-confidence rows as
  leads, not verdicts.
- Intra-block position and gas prices are the only ordering signals used;
  proposer-level MEV infrastructure (private orderflow, off-chain bundles)
  is invisible to this detector.
- Amount-based profit estimation is out of scope (needs receipts/traces);
  `details.victimAmountIn` is recorded when decodable from calldata.
