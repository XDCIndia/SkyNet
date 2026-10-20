/**
 * #1143: operator backfill — slice maths, resume, cancel, retries and a
 * reorg inside the range, with a mocked RPC and an in-memory job table.
 */
import { describe, it, expect, vi } from 'vitest';
import {
  validateBackfill,
  nextSlice,
  createBackfill,
  cancelBackfill,
  advanceBackfill,
  BACKFILL_MAX_ATTEMPTS,
} from '@/lib/indexer-backfill';
import { MAX_BLOCKS_PER_CYCLE } from '@/lib/chain-indexer';

const hashFor = (n: number) => `0x${n.toString(16).padStart(64, 'a')}`;
const TIP = 10_000;

describe('validateBackfill / nextSlice', () => {
  it('rejects bad ranges and ranges over the maximum', () => {
    expect(validateBackfill({ chainId: 50, fromBlock: 5, toBlock: 4 })).toMatch(/<=/);
    expect(validateBackfill({ chainId: 50, fromBlock: -1, toBlock: 4 })).toMatch(/non-negative/);
    expect(validateBackfill({ chainId: 50, fromBlock: 0, toBlock: 99 }, 100)).toBeNull();
    expect(validateBackfill({ chainId: 50, fromBlock: 0, toBlock: 100 }, 100)).toMatch(/maximum/);
  });

  it('caps a slice at MAX_BLOCKS_PER_CYCLE, the job end and the safe tip', () => {
    expect(nextSlice(99, 1000, 5000)).toEqual({ from: 100, to: 100 + MAX_BLOCKS_PER_CYCLE - 1 });
    expect(nextSlice(99, 110, 5000)).toEqual({ from: 100, to: 110 });
    expect(nextSlice(99, 1000, 105)).toEqual({ from: 100, to: 105 });
    expect(nextSlice(105, 1000, 105)).toBeNull();
  });
});

function makeEnv(job: Record<string, any>, opts: { badParentAt?: number; rpcFail?: boolean } = {}) {
  const row: Record<string, any> = { attempts: 0, error: null, status: 'queued', chain_id: 50, ...job };
  const queryFn = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM skynet.indexer_backfill_jobs')) {
      return { rows: ['queued', 'running'].includes(row.status) ? [{ ...row }] : [] };
    }
    if (sql.includes('FROM skynet.chain_indexer_contracts')) return { rows: [] };
    if (sql.includes('UPDATE skynet.indexer_backfill_jobs')) {
      if (!['queued', 'running'].includes(row.status)) return { rows: [] }; // cancelled meanwhile
      if (sql.includes("status = 'cancelled'")) {
        row.status = 'cancelled';
      } else if (sql.includes('SET cursor = $2')) {
        row.cursor = params[1] as number;
        row.attempts = 0;
        row.status = (params[1] as number) >= row.to_block ? 'done' : 'running';
      } else if (sql.includes('attempts = $3')) {
        row.status = params[1] as string;
        row.attempts = params[2] as number;
        row.error = params[3] as string;
      } else {
        row.status = 'running';
      }
      return { rows: [{ ...row }] };
    }
    return { rows: [] };
  });
  const fetchImpl = vi.fn(async (_u: any, init: any) => {
    const { method, params } = JSON.parse(init.body);
    if (opts.rpcFail) return new Response('{}', { status: 502 });
    let result: unknown = null;
    if (method === 'eth_blockNumber') result = `0x${TIP.toString(16)}`;
    if (method === 'eth_getBlockByNumber') {
      const n = parseInt(params[0], 16);
      result = {
        hash: hashFor(n),
        parentHash: n === opts.badParentAt ? hashFor(999_999) : hashFor(n - 1),
        timestamp: '0x1',
        miner: '0x' + 'dd'.repeat(20),
        gasUsed: '0x5208',
        transactions: [],
      };
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  return { row, queryFn, fetchImpl, deps: { queryFn: queryFn as any, fetchImpl: fetchImpl as any, rpcUrlForChain: () => 'https://rpc.example.com' } };
}

describe('advanceBackfill', () => {
  it('returns null when no job is pending', async () => {
    const env = makeEnv({ id: 1, from_block: 0, to_block: 10, cursor: -1, status: 'done' });
    expect(await advanceBackfill(env.deps)).toBeNull();
  });

  it('indexes one bounded slice per tick, stores the cursor and finishes', async () => {
    const env = makeEnv({ id: 1, from_block: 100, to_block: 160, cursor: 99 });
    await advanceBackfill(env.deps);
    expect(env.row).toMatchObject({ cursor: 99 + MAX_BLOCKS_PER_CYCLE, status: 'running' });
    const blockCalls = env.fetchImpl.mock.calls.filter(
      (c: any) => JSON.parse(c[1].body).method === 'eth_getBlockByNumber'
    );
    expect(blockCalls).toHaveLength(MAX_BLOCKS_PER_CYCLE);

    await advanceBackfill(env.deps); // 125..149
    await advanceBackfill(env.deps); // 150..160 -> done
    expect(env.row).toMatchObject({ cursor: 160, status: 'done' });
  });

  it('resumes from the stored cursor after a restart', async () => {
    const env = makeEnv({ id: 2, from_block: 100, to_block: 200, cursor: 149, status: 'running' });
    await advanceBackfill(env.deps);
    const first = JSON.parse(
      env.fetchImpl.mock.calls.find((c: any) => JSON.parse(c[1].body).method === 'eth_getBlockByNumber')![1].body
    );
    expect(parseInt(first.params[0], 16)).toBe(150);
  });

  it('does not overwrite a cancel that lands mid-slice', async () => {
    const env = makeEnv({ id: 3, from_block: 0, to_block: 100, cursor: -1 });
    const before = env.fetchImpl.getMockImplementation()!;
    env.fetchImpl.mockImplementation(async (u: any, i: any) => {
      env.row.status = 'cancelled'; // admin cancels while RPC is in flight
      return before(u, i);
    });
    await advanceBackfill(env.deps);
    expect(env.row.status).toBe('cancelled');
    expect(env.row.cursor).toBe(-1);
  });

  it('fails the slice on a reorg inside the range and never advances the cursor', async () => {
    const env = makeEnv({ id: 4, from_block: 100, to_block: 200, cursor: 99 }, { badParentAt: 105 });
    await advanceBackfill(env.deps);
    expect(env.row.cursor).toBe(99);
    expect(env.row.attempts).toBe(1);
    expect(env.row.status).toBe('running');
    expect(env.row.error).toMatch(/reorg inside range/);
    // the tip cursor row is never touched by a backfill
    expect(env.queryFn.mock.calls.some(([s]) => s.includes('chain_indexer_state'))).toBe(false);
  });

  it(`marks the job failed after ${BACKFILL_MAX_ATTEMPTS} failed slices`, async () => {
    const env = makeEnv({ id: 5, from_block: 0, to_block: 50, cursor: -1 }, { rpcFail: true });
    for (let i = 0; i < BACKFILL_MAX_ATTEMPTS; i++) await advanceBackfill(env.deps);
    expect(env.row.status).toBe('failed');
    expect(await advanceBackfill(env.deps)).toBeNull();
  });
});

describe('createBackfill / cancelBackfill', () => {
  it('stores cursor = from - 1 and rejects unsupported chains', async () => {
    const q = vi.fn().mockResolvedValue({ rows: [{ id: 1 }] });
    const ok = await createBackfill({ chainId: 50, fromBlock: 10, toBlock: 20 }, 'me', q as any, () => true);
    expect(ok.job).toEqual({ id: 1 });
    expect(q.mock.calls[0][1]).toEqual([50, 10, 20, 9, 'me']);

    const bad = await createBackfill({ chainId: 1, fromBlock: 10, toBlock: 20 }, 'me', q as any, () => false);
    expect(bad.error).toMatch(/unsupported/);
    expect(q).toHaveBeenCalledTimes(1);
  });

  it('cancel returns null for a finished or unknown job', async () => {
    const q = vi.fn().mockResolvedValue({ rows: [] });
    expect(await cancelBackfill(9, q as any)).toBeNull();
  });
});
