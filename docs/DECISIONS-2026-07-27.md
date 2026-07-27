# Decision Batch — 2026-07-27

Eight open issues were blocked purely on judgment calls, not on implementation.
This batch resolves all eight and records each as an ADR under `docs/adr/`,
continuing the repo's existing `ADR-NNN-slug.md` convention (ADR-001 was the
SkyNet branding decision, #673).

Authority: delegated architecture/product decision authority, exercised because
the maintainer explicitly delegated rather than answering individually.

| ADR | Issue | Decision | Outcome |
|---|---|---|---|
| [ADR-002](adr/ADR-002-canonical-ui-tree.md) | #82, #83 | **V1 is the canonical UI tree; V2 is retired** via redirects, then deleted | both left open, unblocked |
| [ADR-003](adr/ADR-003-copilot-scope.md) | #425 | Copilot **Phase 1 read-only only**; Claude provider; **no write actions** without a further ADR | re-scoped, open |
| [ADR-004](adr/ADR-004-predictive-failure-scope.md) | #426 | **Statistical forecasting, not ML**; disk-full ETA first; delete dead `ml/` script | re-scoped, open |
| [ADR-005](adr/ADR-005-validator-lifecycle-custody.md) | #428 | **Guidance-only wizard; SkyNet never holds or uses validator keys** | re-scoped, open |
| [ADR-006](adr/ADR-006-marketplace-scope.md) | #436 | **Split**: shipped catalog closes; provider directory becomes a new deferred issue | re-scoped + closed |
| [ADR-007](adr/ADR-007-global-search-split.md) | #374 | **Split**: entity search ships; block/tx search deferred (deep-link first) | re-scoped, open |
| [ADR-008](adr/ADR-008-canary-manager-scope.md) | #415 | **Surface the already-shipped gate engine**; not a duplicate, ~10% of implied size | re-scoped, open |
| [ADR-009](adr/ADR-009-roadmap-tracker-policy.md) | #600 | **Stays open by charter**; body refreshed; deferral set **moot** (all 17 closed) | open by design |

## Why these were blocked

Each required a call that code could not settle:

- **ADR-002** was blocking *six* issues (#82, #83, #97, #101, #102, #103, #107).
  Every "apply consistently across pages" task is unimplementable while two
  live trees exist — the work either gets done twice or silently lands on the
  tree nobody is looking at.
- **ADR-003** and **ADR-005** are security-posture decisions: letting a
  non-deterministic actor reach `restart`/`resync` on live validators, and
  whether a monitoring product becomes a key custodian. Neither is a coding
  choice.
- **ADR-004**, **ADR-006**, **ADR-007** and **ADR-008** all correct issues whose
  stated premise no longer matched the codebase. In three cases the issue
  understated what shipped; in one (#436) it overstated it.

## Cross-cutting findings

Two patterns recur and are worth naming:

1. **Issues drift out of sync with the code, and triage keeps re-deriving the
   same facts.** #426 asked to replace rules with ML when the rules had already
   been replaced by statistics; #415 asked to build an engine that was already
   built and tested; #436 was recorded as "partially implemented" three times
   when the requested feature was at zero. A stale issue is not neutral — it
   costs a full re-audit each time someone picks it up.
2. **Shipped-but-invisible subsystems.** `lib/rollout-gate.ts` (ADR-008) is
   fully implemented, migration-backed, tested, and reachable only by curling an
   admin endpoint. This is the highest effort-to-value ratio in the open set and
   it was indistinguishable from unbuilt work until audited.

## Explicitly ruled out by this batch

- Any new route under `app/v2/` (ADR-002)
- LLM-initiated write actions on nodes (ADR-003)
- Trained ML models and a Python runtime in the deploy path (ADR-004)
- Storing validator private keys, or adding `ethers`/`web3`/`viem` for signing
  (ADR-005)
- Overloading `marketplace_listings` with a provider concept (ADR-006)
- Building a block/transaction index inside SkyNet (ADR-007)

## Deferred with a written path

- Browser wallet-connect for true one-click validator ops (ADR-005)
- Provider directory with the schema delta recorded (ADR-006)
- Block/tx search, deep-link-out evaluated first (ADR-007)
- Control-fleet comparison for canary gates (ADR-008)
