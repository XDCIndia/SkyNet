/**
 * Masternode Snapshot Collector — Issue #811.
 *
 * `skynet.masternode_snapshots` is read by 8+ call sites (stake concentration,
 * decentralization index, sanctions screening, operator attribution, the
 * query builder, validator scoring, the consensus war room, the validators
 * and epoch-status APIs, network upgrades) but nothing in the repository
 * ever inserted a row into it — the table has existed since migration
 * 001_initial_schema and has sat at 0 rows since inception, so every one of
 * those features silently degrades to empty/zero data.
 *
 * This module closes that gap: on a fixed interval it calls the XDC
 * Validator contract via `fetchMasternodeData()` (the only code path that
 * already knows how to read the live masternode set) and upserts one row
 * per candidate (active + standby + penalized) into masternode_snapshots,
 * keyed on (address, epoch) — the same unique constraint migration 122
 * added specifically to keep this table de-duplicated.
 *
 * Cadence: an XDC epoch is 900 blocks (~2s block time => ~30 min per
 * epoch), but this runs every 5 minutes (matching the existing
 * skynet-p2p-crawler / geo-enrich worker cadence) rather than once per
 * epoch so a slow epoch transition or a transient RPC failure doesn't leave
 * the table stale for half an hour. Re-running mid-epoch is a no-op update
 * of the same (address, epoch) row, not a duplicate insert.
 *
 * Degradation: RPC failures (the #811 companion issue notes
 * lib/masternode.ts's live RPC path is itself currently 403ing) are logged
 * and surfaced to lib/job-monitor.ts's failure tracking rather than
 * swallowed, so an operator can see the collector is failing instead of it
 * going quietly dark the way the table itself did for years.
 */

import { query } from './db';
import { logger } from './logger';
import { scheduleJob } from './job-monitor';
import { MASTERNODE_SNAPSHOT_CHAIN_ID } from './xdpos-panel';
import {
  fetchMasternodeData,
  parseStakeXdc,
  type MasternodeInfo,
} from './masternode';

export interface MasternodeSnapshotResult {
  epoch: number;
  blockNumber: number;
  candidateCount: number;
  upserted: number;
}

/**
 * Fetch the current masternode set from the validator contract and upsert
 * one row per candidate into skynet.masternode_snapshots for the epoch the
 * data was observed at.
 */
export async function collectMasternodeSnapshot(
  rpcUrl?: string,
  network?: string,
): Promise<MasternodeSnapshotResult> {
  const data = await fetchMasternodeData(rpcUrl, network);

  const candidates: MasternodeInfo[] = [
    ...data.masternodes,
    ...data.standbynodes,
    ...data.penalized,
  ];

  if (candidates.length === 0) {
    logger.warn('[MasternodeSnapshot] fetchMasternodeData returned zero candidates', {
      epoch: data.epoch,
      blockNumber: data.blockNumber,
    });
    return {
      epoch: data.epoch,
      blockNumber: data.blockNumber,
      candidateCount: 0,
      upserted: 0,
    };
  }

  // Batch upsert. One row per candidate: (address, epoch) is unique
  // (migration 122), so a re-run within the same epoch updates in place.
  const columnsPerRow = 9;
  const values: unknown[] = [];
  const placeholders: string[] = [];

  candidates.forEach((c, i) => {
    const base = i * columnsPerRow;
    placeholders.push(
      `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9})`,
    );
    values.push(
      c.address.toLowerCase(),
      c.status,
      c.owner ?? null,
      parseStakeXdc(c.stake),
      data.epoch,
      data.round,
      data.blockNumber,
      new Date(),
      MASTERNODE_SNAPSHOT_CHAIN_ID,
    );
  });

  await query(
    `INSERT INTO skynet.masternode_snapshots
       (address, status, owner, stake_xdc, epoch, round, block_number, collected_at, chain_id)
     VALUES ${placeholders.join(', ')}
     ON CONFLICT (chain_id, address, epoch) DO UPDATE SET
       status        = EXCLUDED.status,
       owner         = EXCLUDED.owner,
       stake_xdc     = EXCLUDED.stake_xdc,
       round         = EXCLUDED.round,
       block_number  = EXCLUDED.block_number,
       collected_at  = EXCLUDED.collected_at`,
    values,
  );

  logger.info('[MasternodeSnapshot] collected', {
    epoch: data.epoch,
    blockNumber: data.blockNumber,
    candidateCount: candidates.length,
  });

  return {
    epoch: data.epoch,
    blockNumber: data.blockNumber,
    candidateCount: candidates.length,
    upserted: candidates.length,
  };
}

export function startMasternodeSnapshotCollector(
  intervalMs: number = parseInt(process.env.MASTERNODE_SNAPSHOT_INTERVAL_MS || '300000', 10),
): void {
  logger.info(`[MasternodeSnapshot] Starting masternode snapshot collector (${Math.round(intervalMs / 1000)}s interval)`);
  scheduleJob('MasternodeSnapshotCollector', async () => { await collectMasternodeSnapshot(); }, {
    intervalMs,
    runImmediately: true,
  });
}

export function stopMasternodeSnapshotCollector(): void {
  // Timers are cleared centrally by stopAllManagedJobs() (#375); nothing
  // module-local to release.
}
