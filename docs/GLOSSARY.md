# XDPoS v2 Glossary

Terms used across SkyNet for the XDC Network XDPoS v2 consensus. Each entry names
the source file in this repository that defines or uses the term. Where SkyNet
does not measure a value, the entry says so.

## Epoch

A fixed run of 900 blocks. Epoch number = `floor(blockNumber / 900)`. The
masternode set is fixed for the length of an epoch and the checkpoint block is
`epoch * 900`. The per-chain length is `epochLength` in the chain registry; chains
whose value is not confirmed are labelled `registry_unverified`.

Source: `dashboard/lib/network-economics.ts` (`EPOCH_LENGTH`, epoch index),
`dashboard/lib/chains.ts` (`epochLength`), `dashboard/lib/consensus-epoch.ts`
(`getCurrentEpoch`, read from `skynet.masternode_snapshots`),
`docs/XDPoS2_MONITORING.md` (Epoch Structure).

## Round

The XDPoS v2 consensus counter. A round ends with a block (the proposer produced a
block that gathered a QC) or with a timeout (see TC). Round and block number
diverge because v2 started mid-chain, and because timed-out rounds produce no
block. The gap between rounds elapsed and blocks produced is the timeout rate.
RPC: `XDPoS_getV2BlockByNumber` returns `Round`.

Source: `dashboard/lib/xdpos-panel.ts` (`RawV2BlockResult`, `deriveTimeoutRate`).

## QC (Quorum Certificate)

Proof that at least a quorum of the active masternodes voted for a block. SkyNet
derives the quorum threshold as `floor(2n/3) + 1` of the live active masternode
count `n` (108 gives 73; 25 gives 17). This is a formula, not a value the chain
reports. Observed QC signatures are not measured: no writer fills
`skynet.qc_metrics`, so those fields show as unmeasured.

Source: `dashboard/lib/xdpos-panel.ts` (`deriveQuorumThreshold`,
`QC_UNMEASURED_REASON`), `dashboard/lib/chains.ts` (`quorum`),
`docs/XDPoS2_MONITORING.md` (Key Concepts).

## TC (Timeout Certificate)

Proof that a quorum of masternodes timed out in a round, so the round advances
without a block. SkyNet does not read TCs directly. It infers timeouts from the
difference between rounds elapsed and blocks produced between two
`XDPoS_getV2BlockByNumber` samples. Per-validator missed rounds come from
`XDPoS_getMissedRoundsInEpochByBlockNum`.

Source: `dashboard/lib/xdpos-panel.ts` (`deriveTimeoutRate`, `RawMissedRoundsResult`),
`docs/XDPoS2_MONITORING.md` (Key Concepts).

## Masternode

A validator in the active set for the current epoch. It proposes blocks in its
turn and votes on blocks. The active set is read with
`XDPoS_getMasternodesByNumber`; the maximum set size is 108 on mainnet
(`masternodeCount`), but a testnet can differ (Apothem measured 25 active).

Source: `dashboard/lib/xdpos-panel.ts` (live quorum, `Masternodes` field),
`dashboard/lib/chains.ts` (`masternodeCount`).

## Standby (standby node)

A staked candidate that is not in the active set for the current epoch. It can be
promoted at a later epoch boundary. Returned as `Standbynodes` by
`XDPoS_getMasternodesByNumber`. A standby validator produces no blocks, so counting
distinct block producers gives only a lower bound on the registered set.

Source: `dashboard/lib/xdpos-panel.ts` (`Standbynodes`),
`dashboard/lib/promotion-tracker.ts`.

## Penalty (penalized masternode)

A masternode removed from the active set for failing to take part (for example,
missing its rounds). Returned as `Penalty` (a list of addresses) by
`XDPoS_getMasternodesByNumber`. SkyNet records `penalized` and `released`
transitions in `skynet.penalty_events` and serves them at
`/api/v1/masternodes/penalties`.

Source: `dashboard/lib/penalty-tracker.ts`, `dashboard/lib/xdpos-panel.ts`
(`penalizedAddresses`), `dashboard/app/api/v1/masternodes/penalties/route.ts`.

## Gap block

The word has two uses; both appear in this repo.

1. Epoch gap: the last part of an epoch (blocks 450 to 899 in
   `docs/XDPoS2_MONITORING.md`, constants `GAP_START = 450`) used for vote
   collection and preparing the next epoch set. SkyNet uses these constants to
   report epoch progress.
2. Gap-block record: a missed turn, stored in `skynet.gap_blocks` with the expected
   producer, the actual producer and `gap_type`. This table has no writer today,
   so `/api/v1/consensus/gap-blocks` reports `measured: false` instead of a zero
   gap rate.

Source: `dashboard/app/api/v1/consensus/epoch-status/route.ts`,
`dashboard/app/api/v1/consensus/gap-blocks/route.ts`,
`docs/XDPoS2_MONITORING.md` (Gap Blocks).

## Sealing slot

One assigned block position in an epoch. Slot `s` belongs to
`masternodes[s % N]` over the epoch masternode set (round-robin). A slot with no
block from its owner is a missed slot. SkyNet reports sealed and missed slots per
masternode.

Source: `dashboard/lib/sealing-accountability.ts`,
`/api/v1/consensus/sealing-accountability`.

## Checkpoint block

The block at an epoch boundary (`epoch * 900`) where the next masternode set takes
effect and epoch rewards are calculated.

Source: `dashboard/lib/network-economics.ts` (`checkpointBlock`).

## Committed block

A block that the consensus rules have finalised. `XDPoS_getV2BlockByNumber`
returns `Committed`.

Source: `dashboard/lib/xdpos-panel.ts` (`V2BlockInfo.committed`).
