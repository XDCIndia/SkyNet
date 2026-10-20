/**
 * Per-masternode empty-block proposal counter (#1176): 24h and 7d windows
 * derived from skynet.stats_blocks, plus the Prometheus gauge refresh.
 */

import { query } from './db';
import { DEFAULT_CHAIN_ID } from './chains';
import { emptyBlockGauge } from './metrics';
import {
  proposerBlockCounts,
  toEmptyBlockStat,
  type EmptyBlockStat,
} from './db/queries/proposer-empty-blocks';

export const EMPTY_BLOCK_WINDOWS = { h24: 24, d7: 24 * 7 } as const;

export interface MasternodeEmptyBlocks {
  h24: EmptyBlockStat;
  d7: EmptyBlockStat;
}

const exec = (sql: string, params?: any[]) => query(sql, params) as Promise<any>;

export async function getMasternodeEmptyBlocks(
  address: string,
  chainId: number = DEFAULT_CHAIN_ID
): Promise<MasternodeEmptyBlocks> {
  const [d1, d7] = await Promise.all([
    proposerBlockCounts(exec, chainId, EMPTY_BLOCK_WINDOWS.h24, address),
    proposerBlockCounts(exec, chainId, EMPTY_BLOCK_WINDOWS.d7, address),
  ]);
  return {
    h24: toEmptyBlockStat(d1[0]?.empty ?? 0, d1[0]?.total ?? 0),
    d7: toEmptyBlockStat(d7[0]?.empty ?? 0, d7[0]?.total ?? 0),
  };
}

let lastRefresh = 0;
const REFRESH_MS = 60_000;

/** Refresh skynet_masternode_empty_blocks (rate-limited; never throws). */
export async function refreshEmptyBlockGauge(chainId: number = DEFAULT_CHAIN_ID): Promise<void> {
  if (Date.now() - lastRefresh < REFRESH_MS) return;
  lastRefresh = Date.now();
  try {
    const [d1, d7] = await Promise.all([
      proposerBlockCounts(exec, chainId, EMPTY_BLOCK_WINDOWS.h24),
      proposerBlockCounts(exec, chainId, EMPTY_BLOCK_WINDOWS.d7),
    ]);
    emptyBlockGauge.reset();
    for (const r of d1) emptyBlockGauge.labels(r.miner, '24h').set(r.empty);
    for (const r of d7) emptyBlockGauge.labels(r.miner, '7d').set(r.empty);
  } catch {
    lastRefresh = 0; // retry on next scrape; keep previous series
  }
}
