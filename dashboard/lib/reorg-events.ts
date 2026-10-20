/**
 * #1144: chain reorg event log (skynet.chain_reorg_events, migration 256).
 * recordReorg() never throws — a failed write must not stop indexing.
 */
import { queryAll } from '@/lib/db';
import { logger } from '@/lib/logger';
import { setReorgDepthMax } from '@/lib/metrics';

export interface ReorgEventInput {
  chainId: number;
  depth: number;
  forkBlock: number;
  oldHeadHash: string | null;
  newHeadHash: string | null;
  droppedHashes?: string[];
  nodeIds?: string[];
  source: 'indexer' | 'divergence';
}

export interface ReorgFilters {
  chainId?: number;
  since?: Date;
  minDepth?: number;
  limit?: number;
}

export const REORG_LIST_MAX = 500;

type QueryAllFn = (sql: string, params?: unknown[]) => Promise<any[]>;

export async function recordReorg(
  ev: ReorgEventInput,
  queryFn: QueryAllFn = queryAll as QueryAllFn
): Promise<boolean> {
  try {
    await queryFn(
      `INSERT INTO skynet.chain_reorg_events
         (chain_id, depth, fork_block, old_head_hash, new_head_hash,
          dropped_hashes, node_ids, source)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8)`,
      [
        ev.chainId,
        Math.max(1, Math.trunc(ev.depth)),
        ev.forkBlock,
        ev.oldHeadHash,
        ev.newHeadHash,
        JSON.stringify(ev.droppedHashes ?? []),
        JSON.stringify(ev.nodeIds ?? []),
        ev.source,
      ]
    );
    setReorgDepthMax(ev.chainId, ev.depth);
    return true;
  } catch (err) {
    logger.warn('[ReorgEvents] failed to record reorg event', {
      chainId: ev.chainId,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/** Newest first. Returns null when the table is missing (migration 256 not applied). */
export async function listReorgs(
  f: ReorgFilters = {},
  queryFn: QueryAllFn = queryAll as QueryAllFn
): Promise<any[] | null> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (f.chainId !== undefined) { params.push(f.chainId); where.push(`chain_id = $${params.length}`); }
  if (f.since) { params.push(f.since.toISOString()); where.push(`detected_at >= $${params.length}`); }
  if (f.minDepth !== undefined) { params.push(f.minDepth); where.push(`depth >= $${params.length}`); }
  params.push(Math.min(Math.max(1, f.limit ?? 100), REORG_LIST_MAX));
  try {
    return await queryFn(
      `SELECT id, chain_id, detected_at, depth, fork_block, old_head_hash, new_head_hash,
              dropped_hashes, node_ids, source
         FROM skynet.chain_reorg_events
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY detected_at DESC, id DESC
        LIMIT $${params.length}`,
      params
    );
  } catch (err: any) {
    if (err?.code === '42P01' || /does not exist/.test(err?.message ?? '')) return null;
    throw err;
  }
}
