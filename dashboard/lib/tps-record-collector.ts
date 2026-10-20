/**
 * TPS record collector — issue #1206 (T2).
 *
 * For each chain that has a configured RPC endpoint, fetches the newest
 * blocks from the chain (since the last scan) and updates skynet.tps_records
 * when a new peak is found.
 *
 * Env-gated: JOB_TPS_RECORDS_ENABLED=true (default OFF).
 * RPC URLs come from lib/rpc.ts (chainSpecificRpcUrl — own endpoint only, no mainnet fallback).
 */

import { logger } from '@/lib/logger';
import { chainSpecificRpcUrl } from '@/lib/rpc';
import { listRegisteredChainIds } from '@/lib/chains';
import { backfillTpsRecords } from '@/lib/tps-records';

/** Blocks scanned per incremental run per chain (≈ 5 min at 2 s blocks). */
const INCREMENTAL_BLOCKS = 150;
const RPC_BATCH = 20;

/** Track the last-scanned tip per chain across runs within a process lifetime.
 *  ponytail: module-level map, resets on restart — acceptable since records are persisted in DB */
const lastScanned = new Map<number, number>();

async function getChainTip(rpcUrl: string): Promise<number | null> {
  try {
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'eth_blockNumber', params: [], id: 1 }),
      signal: AbortSignal.timeout(5_000),
    });
    const data = await res.json() as { result?: string; error?: unknown };
    if (data.error || !data.result) return null;
    return parseInt(data.result, 16);
  } catch {
    return null;
  }
}

export async function collectAllTpsRecords(): Promise<void> {
  const chainIds = listRegisteredChainIds();

  for (const chainId of chainIds) {
    const rpcUrl = chainSpecificRpcUrl(chainId);
    if (!rpcUrl) continue; // no own RPC configured for this chain

    try {
      const tip = await getChainTip(rpcUrl);
      if (tip == null) continue;

      const prev = lastScanned.get(chainId);
      const fromBlock = prev != null ? prev + 1 : Math.max(1, tip - INCREMENTAL_BLOCKS);
      const toBlock = tip;

      if (fromBlock > toBlock) continue;

      // 20 = max JSON-RPC batch on public chain proxies (e.g. net2030's :8530).
      await backfillTpsRecords(chainId, rpcUrl, fromBlock, toBlock, RPC_BATCH);
      lastScanned.set(chainId, toBlock);
    } catch (err) {
      logger.error('[TpsRecordCollector] scan failed', { err: err instanceof Error ? err.message : String(err), chainId });
    }
  }
}
