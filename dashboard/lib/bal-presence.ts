/**
 * EIP-7928 block access list presence per block (#1192 G3).
 *
 * For chains with an Amsterdam block (lib/network-upgrades.ts) a collector reads
 * recent headers over the chain's own RPC and records whether each carries a
 * non-empty `blockAccessListHash`. Nothing is inferred: a header without the
 * field is stored has_bal=false, and the reader reports a pre-fork block as
 * "pre-fork" (never "missing") using the fork registry.
 */
import { query, queryAll } from './db';
import { logger } from './logger';
import { listChains } from './chains';
import { chainSpecificRpcUrl, rpcCallForChain } from './rpc';
import { forkStatus } from './network-upgrades';

export type BalState = 'present' | 'missing' | 'pre-fork';

export interface BalHeaderInfo {
  hasBal: boolean;
  balHash: string | null;
}

const HASH = /^0x[0-9a-fA-F]{64}$/;

/** Pure: does this header carry a blockAccessListHash? Absent/null/malformed = no. */
export function balFromHeader(header: unknown): BalHeaderInfo {
  const h = (header as { blockAccessListHash?: unknown } | null)?.blockAccessListHash;
  return typeof h === 'string' && HASH.test(h) ? { hasBal: true, balHash: h.toLowerCase() } : { hasBal: false, balHash: null };
}

/** Pure: state shown for one stored block. */
export function classifyBal(blockNumber: number, amsterdamBlock: number, hasBal: boolean): BalState {
  if (blockNumber < amsterdamBlock) return 'pre-fork';
  return hasBal ? 'present' : 'missing';
}

const FETCH_CONCURRENCY = 10;
const RETAIN_BLOCKS = 5_000;

export async function collectBalPresence(chainId: number, window = 200): Promise<number> {
  if (chainSpecificRpcUrl(chainId) === null) return 0;
  const head = Number(await rpcCallForChain(chainId, 'eth_blockNumber', [], { guarded: true }));
  if (!Number.isFinite(head)) return 0;
  const from = Math.max(0, head - window + 1);
  const have = await queryAll<{ block_number: string | number }>(
    `SELECT block_number FROM skynet.block_bal_presence WHERE chain_id = $1 AND block_number >= $2`,
    [chainId, from],
  );
  const known = new Set(have.map((r) => Number(r.block_number)));
  const todo: number[] = [];
  for (let n = from; n <= head; n++) if (!known.has(n)) todo.push(n);

  let stored = 0;
  for (let i = 0; i < todo.length; i += FETCH_CONCURRENCY) {
    const batch = todo.slice(i, i + FETCH_CONCURRENCY);
    const headers = await Promise.all(
      batch.map((n) =>
        rpcCallForChain(chainId, 'eth_getBlockByNumber', ['0x' + n.toString(16), false], { guarded: true }),
      ),
    );
    const values: unknown[] = [];
    const ph: string[] = [];
    batch.forEach((n, j) => {
      if (headers[j] == null) return; // block not (yet) available — record nothing
      const { hasBal, balHash } = balFromHeader(headers[j]);
      const b = values.length;
      values.push(chainId, n, hasBal, balHash);
      ph.push(`($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4})`);
    });
    if (ph.length === 0) continue;
    await query(
      `INSERT INTO skynet.block_bal_presence (chain_id, block_number, has_bal, bal_hash)
       VALUES ${ph.join(', ')} ON CONFLICT (chain_id, block_number) DO NOTHING`,
      values,
    );
    stored += ph.length;
  }
  await query(`DELETE FROM skynet.block_bal_presence WHERE chain_id = $1 AND block_number < $2`, [
    chainId,
    head - RETAIN_BLOCKS,
  ]);
  return stored;
}

/** One cycle over every chain that has an Amsterdam block and its own RPC. */
export async function collectAllBalPresence(): Promise<Record<number, number>> {
  const out: Record<number, number> = {};
  for (const cfg of listChains()) {
    if (forkStatus(cfg.chainId, null)?.amsterdamBlock == null) continue;
    try {
      out[cfg.chainId] = await collectBalPresence(cfg.chainId);
    } catch (err) {
      logger.warn('[BalPresence] chain poll failed', {
        chainId: cfg.chainId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return out;
}

export interface BalStrip {
  chainId: number;
  amsterdamBlock: number;
  blocks: { number: number; state: BalState; balHash: string | null }[];
  summary: Record<BalState, number>;
}

/** Last `limit` recorded blocks, newest first. null when the chain has no Amsterdam block. */
export async function getBalStrip(chainId: number, limit = 200): Promise<BalStrip | null> {
  const amsterdamBlock = forkStatus(chainId, null)?.amsterdamBlock ?? null;
  if (amsterdamBlock === null) return null;
  const rows = await queryAll<{ block_number: string | number; has_bal: boolean; bal_hash: string | null }>(
    `SELECT block_number, has_bal, bal_hash FROM skynet.block_bal_presence
      WHERE chain_id = $1 ORDER BY block_number DESC LIMIT $2`,
    [chainId, limit],
  );
  const summary: Record<BalState, number> = { present: 0, missing: 0, 'pre-fork': 0 };
  const blocks = rows.map((r) => {
    const number = Number(r.block_number);
    const state = classifyBal(number, amsterdamBlock, r.has_bal);
    summary[state]++;
    return { number, state, balHash: r.bal_hash };
  });
  return { chainId, amsterdamBlock, blocks, summary };
}
