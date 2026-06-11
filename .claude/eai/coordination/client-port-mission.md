# Client-Port Mission Playbook

How the eAI fleet runs a **blockchain client port** — bringing a new execution client (Erigon, Reth, Besu, Nethermind, …) to parity with the canonical chain client (e.g. a geth fork). This is the highest-stakes mission type in the fleet: a single wrong byte in a consensus path forks the network.

**Orchestration:** 👑 **Prime (Fable 5)** owns the port strategy and every consensus-architecture call. 🎯 **Lead (Opus 4.8)** runs the phase loops. Blockchain workers execute per their tier.

## The sacred constraint

For canonical block N + pre-state, the ported client MUST produce **identical post-state root, receipts root, and block hash** to the canonical chain.

- ✗ Never "improve" consensus rules during port work (rewards, validator selection, epoch boundaries).
- ✗ Never change RLP encoding of any block / header / receipt field.
- ✗ Never merge upstream code touching consensus interfaces without re-running the parity harness.
- ✗ Never optimize consensus paths before bit-perfect parity is verified.
- ✓ Every consensus-touching commit runs the parity harness.
- ✓ Every deviation from upstream defaults gets an ADR.
- ✓ **A parity mismatch is a P0**: all work stops, Lead is notified immediately, and root-cause analysis begins. If the cause may be architectural, Lead escalates to Prime.

## Phases

| Phase | Owner | Gate to advance |
|-------|-------|-----------------|
| **0 — Discover** | Lead → fast/senior workers | `STATE_OF_THE_FORK` report: fork base, upstream drift, customization inventory, build/test status, completion estimate |
| **1 — Strategy** | **Prime** (mandatory) | Catch-up strategy decided (big-bang merge vs incremental vs freeze) with documented risks |
| **2 — Parity harness** | Lead → Consensus Parity Engineer | Harness replays canonical blocks and reports exact mismatches; wired into CI for consensus-touching paths |
| **3 — Consensus port** | Lead → client engineer + Consensus Parity Engineer | Block validation parity over the agreed range (header hash, seals, validator sets) |
| **4 — State parity** | Lead → client engineer + Consensus Parity Engineer | State root + receipts root + block hash parity over the agreed replay range |
| **5 — Sync** | Lead → P2P & Sync Engineer | Testnet genesis→head sync over p2p; head hash matches a public explorer |
| **6 — Mainnet sync** | Lead (Prime sign-off to start) | Same as 5 on mainnet — **never attempted before 5 is green** |
| **7 — RPC parity** | Lead → RPC Parity Engineer | Method-by-method parity report vs canonical client |
| **8 — Ops & release** | Lead → Node Operator + Fleet Monitoring | External operator can run a syncing node from the docs; release tagged |

## Escalation triggers (port-specific)

| Event | Route |
|-------|-------|
| Parity mismatch (hash / state root / receipts root) | **P0 → Lead immediately**; architectural cause → Prime |
| Proposal to rewrite an existing fork module (vs continue its trajectory) | Prime (with draft ADR) |
| Any decision that changes block-hash output | Prime |
| Upstream and fork both modified the same consensus code | Prime |
| State-model adaptation design (e.g. StateDB → IntraBlockState) | Prime |
| Block-production design for a validator client | Prime |
| Routine build break, test failure in non-consensus code | Worker fixes; Lead tracks |

**Prime budget still applies (≤5/phase).** The triggers above are exactly what the budget is for — don't spend it on anything else.

## Worker routing for port tasks

| Task | Worker | Tier |
|------|--------|------|
| Consensus engine port, state adaptation | client engineer (Geth/Erigon/Reth/Besu/Nethermind) | senior |
| Parity harness + verification runs | Consensus Parity Engineer | senior |
| Wire protocol / sync interop | P2P & Sync Engineer | senior |
| Genesis/chainspec translation | Chainspec & Genesis Engineer | senior (+ parity pass before merge) |
| RPC diff harness + method sweep | RPC Parity Engineer | bulk |
| Dashboards, exporters, health scoring | Fleet Monitoring Engineer | bulk |
| Node deployment, snapshots, runbooks | Node Operator | fast |
| Docs, changelogs, ADR formatting | Technical Writer | fast |

## Respect work already done

Ports are usually inherited, not greenfield. Before changing anything: understand what the previous team built (code + git log + ADRs), assess what's complete/stubbed/broken, and **continue the trajectory**. Rewrite a module only when it's demonstrably broken AND the approach has a fundamental flaw AND an ADR documents why AND Prime approves.
