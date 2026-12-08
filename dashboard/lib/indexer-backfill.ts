/**
 * #1143: operator-triggered historical backfill for the chain indexer.
 *
 * Jobs live in skynet.indexer_backfill_jobs (migration 255). Each tick of the
 * JOB_INDEXER_BACKFILL job advances ONE slice (<= MAX_BLOCKS_PER_CYCLE blocks)
 * of the oldest queued/running job, so RPC use is bounded and a restart just
 * resumes from the stored cursor. The backfill never touches the tip cursor in
 * skynet.chain_indexer_state; it reuses indexRange() with parent-hash checks.
 */
import { query } from '@/lib/db';
import { logger } from '@/lib/logger';
import { jsonRpcCall, rpcUrlForChain } from './contract-watches';
import { parseHexBlockNumber } from './rpc-probes';
import { beaconUrlForChain } from './beacon-size';
import {
  INDEXER_CONFIRMATIONS,
  MAX_BLOCKS_PER_CYCLE,
  eventDefsByTopic0,
  indexRange,
  rowToContract,
  type IndexCycleSummary,
} from './chain-indexer';

type QueryFn = (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>;

export const BACKFILL_MAX_ATTEMPTS = 3;
const DEFAULT_MAX_BLOCKS = 100_000;

export function maxBackfillBlocks(): number {
  const n = parseInt(process.env.INDEXER_BACKFILL_MAX_BLOCKS || '', 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_BLOCKS;
}

export interface BackfillInput {
  chainId: number;
  fromBlock: number;
  toBlock: number;
}

/** Returns an error message, or null when the range is acceptable. */
export function validateBackfill(i: BackfillInput, max = maxBackfillBlocks()): string | null {
  for (const [k, v] of Object.entries(i)) {
    if (!Number.isSafeInteger(v) || v < 0) return `${k} must be a non-negative integer`;
  }
  if (i.fromBlock > i.toBlock) return 'fromBlock must be <= toBlock';
  if (i.toBlock - i.fromBlock + 1 > max) return `range exceeds maximum of ${max} blocks`;
  return null;
}

/** Next inclusive slice after `cursor`, bounded by job end, safe tip and per-tick cap. */
export function nextSlice(
  cursor: number,
  toBlock: number,
  safeTip: number
): { from: number; to: number } | null {
  const from = cursor + 1;
  const end = Math.min(toBlock, safeTip, from + MAX_BLOCKS_PER_CYCLE - 1);
  return from > end ? null : { from, to: end };
}

export async function createBackfill(
  input: BackfillInput,
  createdBy: string | null,
  queryFn: QueryFn = query,
  hasRpc: (chainId: number) => boolean = (c) => rpcUrlForChain(c) !== null
): Promise<{ job?: any; error?: string }> {
  const error = validateBackfill(input);
  if (error) return { error };
  if (!hasRpc(input.chainId)) return { error: `unsupported chain_id ${input.chainId}` };
  const res = await queryFn(
    `INSERT INTO skynet.indexer_backfill_jobs
       (chain_id, from_block, to_block, cursor, created_by)
     VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [input.chainId, input.fromBlock, input.toBlock, input.fromBlock - 1, createdBy]
  );
  return { job: res.rows[0] };
}

export async function listBackfills(limit = 50, queryFn: QueryFn = query): Promise<any[]> {
  const res = await queryFn(
    `SELECT * FROM skynet.indexer_backfill_jobs ORDER BY id DESC LIMIT $1`,
    [Math.min(Math.max(1, limit), 200)]
  );
  return res.rows;
}

export async function cancelBackfill(id: number, queryFn: QueryFn = query): Promise<any | null> {
  const res = await queryFn(
    `UPDATE skynet.indexer_backfill_jobs
        SET status = 'cancelled', updated_at = NOW()
      WHERE id = $1 AND status IN ('queued','running')
      RETURNING *`,
    [id]
  );
  return res.rows[0] ?? null;
}

export interface BackfillDeps {
  queryFn?: QueryFn;
  fetchImpl?: typeof fetch;
  rpcUrlForChain?: (chainId: number) => string | null;
}

/** Advance one slice of the oldest queued/running job. Returns the job id advanced, or null. */
export async function advanceBackfill(deps: BackfillDeps = {}): Promise<number | null> {
  const queryFn = deps.queryFn ?? query;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const urlFor = deps.rpcUrlForChain ?? rpcUrlForChain;

  const jobRes = await queryFn(
    `SELECT * FROM skynet.indexer_backfill_jobs
      WHERE status IN ('queued','running') ORDER BY id LIMIT 1`
  );
  const job = jobRes.rows[0];
  if (!job) return null;
  const id = Number(job.id);
  const chainId = Number(job.chain_id);
  const cursor = Number(job.cursor);
  const toBlock = Number(job.to_block);
  const attempts = Number(job.attempts ?? 0);

  // Every write is guarded on status so a concurrent cancel is never overwritten.
  const fail = async (message: string) => {
    const failed = attempts + 1 >= BACKFILL_MAX_ATTEMPTS;
    await queryFn(
      `UPDATE skynet.indexer_backfill_jobs
          SET status = $2, attempts = $3, error = $4, updated_at = NOW()
        WHERE id = $1 AND status IN ('queued','running')`,
      [id, failed ? 'failed' : 'running', attempts + 1, message.slice(0, 500)]
    );
    logger.warn('[IndexerBackfill] slice failed', { id, attempt: attempts + 1, message });
  };

  const rpcUrl = urlFor(chainId);
  if (!rpcUrl) {
    await fail(`unsupported chain_id ${chainId}`);
    return id;
  }
  const tipRes = await jsonRpcCall(rpcUrl, 'eth_blockNumber', [], fetchImpl);
  const tip = tipRes.ok ? parseHexBlockNumber(tipRes.result) : null;
  if (tip === null) {
    await fail(`eth_blockNumber failed: ${(tipRes as any).error ?? 'invalid result'}`);
    return id;
  }

  const slice = nextSlice(cursor, toBlock, tip - INDEXER_CONFIRMATIONS);
  if (!slice) {
    // Range ahead of the safe tip: wait for the chain, nothing to do this tick.
    await queryFn(
      `UPDATE skynet.indexer_backfill_jobs SET status = 'running', updated_at = NOW()
        WHERE id = $1 AND status IN ('queued','running')`,
      [id]
    );
    return id;
  }

  const contractsRes = await queryFn(
    `SELECT id, chain_id, address, name, events, is_active
       FROM skynet.chain_indexer_contracts WHERE chain_id = $1 AND is_active ORDER BY id`,
    [chainId]
  );
  const contracts = contractsRes.rows.map(rowToContract);
  const summary: IndexCycleSummary = {
    chainsProcessed: 1, blocksIndexed: 0, transactionsIndexed: 0, logsIndexed: 0,
    eventsDecoded: 0, reorgsHandled: 0, errored: 0, tableMissing: false,
  };
  let result: { ok: boolean; lastHash: string | null; error?: string };
  try {
    result = await indexRange(
      {
        chainId, rpcUrl, queryFn, fetchImpl, contracts, summary, beaconUrl: beaconUrlForChain(chainId),
        decoderByAddress: new Map(contracts.map((c) => [c.address, eventDefsByTopic0(c.events)] as const)),
      },
      slice.from,
      slice.to,
      { backfill: true }
    );
  } catch (err) {
    result = { ok: false, lastHash: null, error: err instanceof Error ? err.message : String(err) };
  }
  if (!result.ok) {
    await fail(result.error ?? 'slice failed');
    return id;
  }

  await queryFn(
    `UPDATE skynet.indexer_backfill_jobs
        SET cursor = $2, attempts = 0, error = NULL, updated_at = NOW(),
            status = CASE WHEN $2 >= to_block THEN 'done' ELSE 'running' END
      WHERE id = $1 AND status IN ('queued','running')`,
    [id, slice.to]
  );
  return id;
}
