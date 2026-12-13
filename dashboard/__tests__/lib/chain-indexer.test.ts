/**
 * Unit tests for the chain-data indexer (issue #679):
 *   - ABI event decoding against known-answer vectors
 *   - one indexing cycle (blocks/txs/logs/cursor) with mocked RPC + DB
 *   - reorg rewind (stored cursor hash disagrees with canonical chain)
 *   - degradation: RPC failure marks the chain errored, missing migration
 *     tables idle quietly
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  decodeAbiWord,
  decodeEventLog,
  runChainIndexer,
  INDEXER_CONFIRMATIONS,
  INDEXED_CHAIN_IDS,
  handleReorgIfNeeded,
  type AbiEventDef,
} from '@/lib/chain-indexer';
import { eventTopic0 } from '@/lib/keccak256';
import { FAVOURITE_CHAIN_IDS } from '@/lib/chains';

describe('INDEXED_CHAIN_IDS default (#826)', () => {
  it('follows the chain registry favourites, not a hardcoded [50, 51] pair', () => {
    // Before the fix this was literally [50, 51], silently dropping 5151
    // and 34093 (one of the largest fleets on this instance) from the
    // indexer's default chain set.
    expect([...INDEXED_CHAIN_IDS].sort((a, b) => a - b)).toEqual(
      [...FAVOURITE_CHAIN_IDS].sort((a, b) => a - b)
    );
    expect(INDEXED_CHAIN_IDS).toContain(5052);
    expect(INDEXED_CHAIN_IDS).toContain(5151);
  });
});

// ─────────────────────────────────────────────────────────────
// ABI decoding (pure)
// ─────────────────────────────────────────────────────────────

const TRANSFER_DEF: AbiEventDef = {
  name: 'Transfer',
  signature: 'Transfer(address,address,uint256)',
  inputs: [
    { name: 'from', type: 'address', indexed: true },
    { name: 'to', type: 'address', indexed: true },
    { name: 'value', type: 'uint256', indexed: false },
  ],
};

// Well-known ERC-20 Transfer topic0.
const TRANSFER_TOPIC0 = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

const pad32 = (hex: string) => hex.replace(/^0x/, '').padStart(64, '0');
const ADDR_A = '0x' + '11'.repeat(20);
const ADDR_B = '0x' + '22'.repeat(20);

describe('decodeAbiWord', () => {
  it('decodes addresses, integers, bools and fixed bytes', () => {
    expect(decodeAbiWord('address', pad32(ADDR_A))).toBe(ADDR_A);
    expect(decodeAbiWord('uint256', pad32('3e8'))).toBe('1000');
    expect(decodeAbiWord('uint8', pad32('ff'))).toBe('255');
    // int256 two's complement: all-ones word is -1
    expect(decodeAbiWord('int256', 'f'.repeat(64))).toBe('-1');
    expect(decodeAbiWord('bool', pad32('1'))).toBe('true');
    expect(decodeAbiWord('bool', pad32('0'))).toBe('false');
    expect(decodeAbiWord('bytes4', 'deadbeef'.padEnd(64, '0'))).toBe('0xdeadbeef');
  });

  it('returns null for malformed words and unsupported types', () => {
    expect(decodeAbiWord('uint256', 'abc')).toBeNull();
    expect(decodeAbiWord('string', pad32('1'))).toBeNull();
    expect(decodeAbiWord('uint256', 'g'.repeat(64))).toBeNull();
  });
});

describe('decodeEventLog', () => {
  const topics = [TRANSFER_TOPIC0, `0x${pad32(ADDR_A)}`, `0x${pad32(ADDR_B)}`];
  const data = `0x${pad32('de0b6b3a7640000')}`; // 1e18 wei

  it('decodes a Transfer log into named args', () => {
    const decoded = decodeEventLog(TRANSFER_DEF, topics, data);
    expect(decoded).not.toBeNull();
    expect(decoded!.name).toBe('Transfer');
    expect(decoded!.args).toEqual([
      { name: 'from', type: 'address', value: ADDR_A },
      { name: 'to', type: 'address', value: ADDR_B },
      { name: 'value', type: 'uint256', value: '1000000000000000000' },
    ]);
  });

  it('computes the expected topic0 from the signature', () => {
    expect(eventTopic0(TRANSFER_DEF.signature)).toBe(TRANSFER_TOPIC0);
  });

  it('returns null when topic0 does not match the event signature', () => {
    const wrong = [`0x${'0'.repeat(64)}`, ...topics.slice(1)];
    expect(decodeEventLog(TRANSFER_DEF, wrong, data)).toBeNull();
  });

  it('returns null when the topic count does not match the indexed inputs', () => {
    expect(decodeEventLog(TRANSFER_DEF, [TRANSFER_TOPIC0], data)).toBeNull();
  });

  it('returns null when the data payload is truncated', () => {
    expect(decodeEventLog(TRANSFER_DEF, topics, '0x1234')).toBeNull();
  });

  it('renders indexed dynamic values as their topic hash', () => {
    const def: AbiEventDef = {
      name: 'Note',
      signature: 'Note(string)',
      inputs: [{ name: 'message', type: 'string', indexed: true }],
    };
    const topic0 = eventTopic0(def.signature);
    const hashTopic = `0x${'ab'.repeat(32)}`;
    const decoded = decodeEventLog(def, [topic0, hashTopic], '0x');
    expect(decoded).not.toBeNull();
    expect(decoded!.args[0]).toEqual({ name: 'message', type: 'string', value: hashTopic });
  });
});

// ─────────────────────────────────────────────────────────────
// Indexing cycle (mocked RPC + DB)
// ─────────────────────────────────────────────────────────────

const WXDC = '0x' + 'cc'.repeat(20);
const TIP = 512;
const SAFE_TIP = TIP - INDEXER_CONFIRMATIONS; // 508

const hashFor = (n: number) => `0x${n.toString(16).padStart(64, 'a')}`;

function contractRow() {
  return {
    id: 1,
    chain_id: 50,
    address: WXDC,
    name: 'Wrapped XDC (WXDC)',
    events: JSON.stringify([TRANSFER_DEF]),
    is_active: true,
  };
}

function makeBlock(n: number, withTx = true) {
  return {
    hash: hashFor(n),
    parentHash: hashFor(n - 1),
    timestamp: `0x${(1_700_000_000 + n).toString(16)}`,
    miner: '0x' + 'dd'.repeat(20),
    gasUsed: '0x5208',
    transactions: withTx
      ? [
          {
            hash: `0x${n.toString(16).padStart(64, 'e')}`,
            from: ADDR_A,
            to: ADDR_B,
            value: '0xde0b6b3a7640000',
            gas: '0x5208',
            input: '0xa9059cbb' + '0'.repeat(128),
          },
        ]
      : [],
  };
}

function makeTransferLog(blockNumber: number) {
  return {
    transactionHash: `0x${blockNumber.toString(16).padStart(64, 'e')}`,
    logIndex: '0x0',
    blockNumber: `0x${blockNumber.toString(16)}`,
    address: WXDC,
    topics: [TRANSFER_TOPIC0, `0x${pad32(ADDR_A)}`, `0x${pad32(ADDR_B)}`],
    data: `0x${pad32('de0b6b3a7640000')}`,
  };
}

interface MockCtx {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  queryFn: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fetchImpl: any;
  statements: Array<{ sql: string; params: unknown[] }>;
}

function makeCtx(opts: {
  cursorBlock?: number;
  cursorHash?: string | null;
  rpcHandler?: (method: string, params: any[]) => { status?: number; body?: unknown };
}): MockCtx {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  const queryFn = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM skynet.chain_indexer_contracts')) {
      return { rows: [contractRow()] };
    }
    if (sql.includes('skynet.chain_indexer_state') && sql.includes('RETURNING')) {
      return {
        rows: [
          {
            last_indexed_block: opts.cursorBlock ?? 500,
            last_indexed_hash: opts.cursorHash !== undefined ? opts.cursorHash : hashFor(500),
          },
        ],
      };
    }
    if (sql.includes('SELECT hash FROM skynet.chain_blocks')) {
      // Reorg walk: stored chain matches canonical hashes by default.
      return { rows: [{ hash: hashFor(Number(params[1])) }] };
    }
    statements.push({ sql, params });
    return { rows: [] };
  });

  const defaultRpc = (method: string, params: any[]) => {
    if (method === 'eth_blockNumber') {
      return { body: { jsonrpc: '2.0', id: 1, result: `0x${TIP.toString(16)}` } };
    }
    if (method === 'eth_getBlockByNumber') {
      const n = parseInt(params[0], 16);
      return { body: { jsonrpc: '2.0', id: 1, result: makeBlock(n) } };
    }
    if (method === 'eth_getLogs') {
      return { body: { jsonrpc: '2.0', id: 1, result: [makeTransferLog(SAFE_TIP)] } };
    }
    return { body: { jsonrpc: '2.0', id: 1, result: null } };
  };

  const handler = opts.rpcHandler ?? defaultRpc;
  const fetchImpl = vi.fn(async (_url: any, init: any) => {
    const { method, params } = JSON.parse(init.body);
    const result = handler(method, params) as { status?: number; body?: unknown };
    const { status = 200, body } = result;
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  });

  return { queryFn, fetchImpl, statements };
}

const urlForChain = (chainId: number) =>
  chainId === 50 ? 'https://rpc.example.com' : null;

describe('runChainIndexer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('indexes blocks, transactions and decoded logs, then advances the cursor', async () => {
    const ctx = makeCtx({ cursorBlock: 500 });
    const summary = await runChainIndexer({
      queryFn: ctx.queryFn as any,
      fetchImpl: ctx.fetchImpl as any,
      rpcUrlForChain: urlForChain,
      chainIds: [50],
    });

    expect(summary.tableMissing).toBe(false);
    expect(summary.errored).toBe(0);
    expect(summary.blocksIndexed).toBe(8); // 501..508
    expect(summary.transactionsIndexed).toBe(8);
    expect(summary.logsIndexed).toBe(1);
    expect(summary.eventsDecoded).toBe(1);
    expect(summary.reorgsHandled).toBe(0);

    // Log insert carried the decoded Transfer payload.
    const logInsert = ctx.statements.find((s) => s.sql.includes('INSERT INTO skynet.chain_logs'));
    expect(logInsert).toBeDefined();
    expect(logInsert!.params[4]).toBe(WXDC); // address
    expect(logInsert!.params[10]).toBe('Transfer'); // event_name
    const decoded = JSON.parse(String(logInsert!.params[11]));
    expect(decoded.args).toEqual([
      { name: 'from', type: 'address', value: ADDR_A },
      { name: 'to', type: 'address', value: ADDR_B },
      { name: 'value', type: 'uint256', value: '1000000000000000000' },
    ]);

    // Cursor advanced to the scanned tip with its canonical hash.
    const cursorUpdate = ctx.statements.find(
      (s) => s.sql.includes('last_indexed_block = $2') && s.sql.includes("status = 'ok'")
    );
    expect(cursorUpdate).toBeDefined();
    expect(cursorUpdate!.params).toEqual([50, SAFE_TIP, hashFor(SAFE_TIP), TIP]);

    // eth_getLogs scanned the indexed range for the registered contract.
    const getLogsCall = ctx.fetchImpl.mock.calls
      .map((c: any) => JSON.parse(c[1].body))
      .find((b: any) => b.method === 'eth_getLogs')!;
    expect(getLogsCall.params[0]).toMatchObject({
      address: [WXDC],
      fromBlock: `0x${(501).toString(16)}`,
      toBlock: `0x${SAFE_TIP.toString(16)}`,
    });
  });

  it('rewinds orphaned rows and re-indexes when a reorg is detected', async () => {
    const orphanedHash = `0x${'f'.repeat(64)}`;
    const ctx = makeCtx({ cursorBlock: 500, cursorHash: orphanedHash });
    const summary = await runChainIndexer({
      queryFn: ctx.queryFn as any,
      fetchImpl: ctx.fetchImpl as any,
      rpcUrlForChain: urlForChain,
      chainIds: [50],
    });

    expect(summary.errored).toBe(0);
    expect(summary.reorgsHandled).toBe(1);

    // All three data tables were deleted above the fork point (499: the
    // walk-back matched the stored hash at 499 against the canonical one).
    for (const table of ['chain_logs', 'chain_transactions', 'chain_blocks']) {
      const del = ctx.statements.find(
        (s) => s.sql.includes(`DELETE FROM skynet.${table}`)
      );
      expect(del, `missing delete for ${table}`).toBeDefined();
      expect(del!.params).toEqual([50, 499]);
    }

    // #1144: exactly one reorg event row for the unwind (depth 500 - 499).
    const reorgRows = ctx.statements.filter((s) => s.sql.includes('INSERT INTO skynet.chain_reorg_events'));
    expect(reorgRows).toHaveLength(1);
    expect(reorgRows[0]!.params.slice(0, 5)).toEqual([50, 1, 499, orphanedHash, hashFor(500)]);
    expect(reorgRows[0]!.params[7]).toBe('indexer');

    // Cursor rewound to the fork point, then re-indexed 500..508.
    expect(summary.blocksIndexed).toBe(9);
    const cursorUpdate = ctx.statements.find(
      (s) => s.sql.includes('last_indexed_block = $2') && s.sql.includes("status = 'ok'")
    );
    expect(cursorUpdate!.params).toEqual([50, SAFE_TIP, hashFor(SAFE_TIP), TIP]);
  });

  it('marks the chain errored when the RPC is down and never throws', async () => {
    const ctx = makeCtx({
      cursorBlock: 500,
      rpcHandler: () => ({ status: 502 }),
    });
    const summary = await runChainIndexer({
      queryFn: ctx.queryFn as any,
      fetchImpl: ctx.fetchImpl as any,
      rpcUrlForChain: urlForChain,
      chainIds: [50],
    });

    expect(summary.errored).toBe(1);
    expect(summary.blocksIndexed).toBe(0);
    const errUpsert = ctx.statements.find(
      (s) => s.sql.includes('chain_indexer_state') && s.sql.includes("'errored'")
    );
    expect(errUpsert).toBeDefined();
    expect(errUpsert!.params[0]).toBe(50);
  });

  it('idles quietly when the migration-199 tables are missing', async () => {
    const queryFn = vi.fn(async () => {
      throw new Error('relation "skynet.chain_indexer_contracts" does not exist');
    });
    const summary = await runChainIndexer({
      queryFn: queryFn as any,
      fetchImpl: vi.fn() as any,
      rpcUrlForChain: urlForChain,
      chainIds: [50],
    });
    expect(summary.tableMissing).toBe(true);
    expect(summary.errored).toBe(0);
  });

  it('backfills only INITIAL_BACKFILL_BLOCKS on a fresh cursor', async () => {
    const ctx = makeCtx({ cursorBlock: -1, cursorHash: null });
    const summary = await runChainIndexer({
      queryFn: ctx.queryFn as any,
      fetchImpl: ctx.fetchImpl as any,
      rpcUrlForChain: urlForChain,
      chainIds: [50],
    });

    expect(summary.errored).toBe(0);
    // Fresh cursor starts at safeTip - 100 + 1 = 409, capped to 25 blocks/cycle.
    expect(summary.blocksIndexed).toBe(25);
    const cursorUpdate = ctx.statements.find(
      (s) => s.sql.includes('last_indexed_block = $2') && s.sql.includes("status = 'ok'")
    );
    expect(cursorUpdate!.params[1]).toBe(SAFE_TIP - 100 + 25);
  });
});

// ─────────────────────────────────────────────────────────────
// #1327: genesis-declaring chain (708091750 = pq-devnet-4)
// ─────────────────────────────────────────────────────────────
describe('genesis guard (#1327)', () => {
  const CHAIN = 708091750;
  const DECLARED = '0xe14f9e0b953854b4045eed01a363df9e5a6e5a90542d634be4c7f74abb019f86';
  const rpcWithGenesis = (genesis: string | null) => (method: string, params: any[]) => {
    if (method === 'eth_blockNumber') return { body: { result: `0x${TIP.toString(16)}` } };
    if (method === 'eth_getBlockByNumber') {
      const n = parseInt(params[0], 16);
      return { body: { result: n === 0 ? (genesis ? { hash: genesis } : null) : makeBlock(n) } };
    }
    return { body: { result: [] } };
  };
  const run = (ctx: MockCtx) =>
    runChainIndexer({ queryFn: ctx.queryFn, fetchImpl: ctx.fetchImpl, rpcUrlForChain: () => 'https://ref.example', chainIds: [CHAIN] });

  it('skips indexing (and says why) when the RPC genesis is not the declared one', async () => {
    const ctx = makeCtx({ rpcHandler: rpcWithGenesis(`0x${'1'.repeat(64)}`) });
    const summary = await run(ctx);
    expect(summary.errored).toBe(1);
    expect(summary.blocksIndexed).toBe(0);
    expect(ctx.statements.some((s) => s.sql.includes('INSERT INTO skynet.chain_blocks'))).toBe(false);
    const err = ctx.statements.find((s) => s.sql.includes("status = 'errored'"));
    expect(String(err!.params[1])).toContain('genesis mismatch');
  });

  it('is an errored retry (not a mismatch) when block 0 cannot be read', async () => {
    const ctx = makeCtx({ rpcHandler: rpcWithGenesis(null) });
    expect((await run(ctx)).errored).toBe(1);
    expect(ctx.statements.some((s) => s.sql.includes('INSERT INTO skynet.chain_blocks'))).toBe(false);
  });

  it('indexes when block 0 matches; a cursor on an old-genesis block restarts without any DELETE', async () => {
    const ctx = makeCtx({ cursorBlock: 13345, cursorHash: hashFor(13345), rpcHandler: rpcWithGenesis(DECLARED) });
    const base = ctx.queryFn.getMockImplementation()!;
    ctx.queryFn.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('foreign_genesis') && sql.includes('chain_id = $1 AND number = $2')) return { rows: [{ foreign_genesis: true }] };
      return base(sql, params);
    });
    const summary = await run(ctx);
    expect(summary.errored).toBe(0);
    expect(summary.reorgsHandled).toBe(0);
    expect(summary.blocksIndexed).toBeGreaterThan(0);
    expect(ctx.statements.some((s) => s.sql.includes('DELETE FROM'))).toBe(false);
    expect(ctx.statements.some((s) => s.sql.includes('last_indexed_block = -1'))).toBe(true);
  });

  it('blocks view only reads rows at or after the declared genesis timestamp', async () => {
    const { queryChainBlocks } = await import('@/lib/chain-indexer');
    const db = await import('@/lib/db');
    const spy = vi.spyOn(db, 'query').mockResolvedValue({ rows: [] } as any);
    await queryChainBlocks(CHAIN, 10);
    expect(String(spy.mock.calls[0]![0])).toContain('timestamp >= to_timestamp($3)');
    expect(spy.mock.calls[0]![1]).toEqual([CHAIN, 10, 1797066000]);
    await queryChainBlocks(50, 10);
    expect(spy.mock.calls[1]![1]).toEqual([50, 10, null]);
    spy.mockRestore();
  });

  it('a real reorg on a genesis chain stops at old-genesis rows and only deletes rows indexed after the genesis', async () => {
    const stmts: Array<{ sql: string; params: unknown[] }> = [];
    const queryFn = vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('foreign_genesis')) return { rows: [{ hash: `0x${'9'.repeat(64)}`, foreign_genesis: true }] };
      stmts.push({ sql, params });
      return { rows: [] };
    });
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ result: makeBlock(100) }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const r = await handleReorgIfNeeded(queryFn as any, 'https://x', CHAIN, 100, `0x${'f'.repeat(64)}`, fetchImpl as any, 1797066000);
    expect(r).toEqual({ cursor: 99, rewound: true });
    const dels = stmts.filter((x) => x.sql.startsWith('DELETE'));
    expect(dels).toHaveLength(3);
    for (const d of dels) {
      expect(d.sql).toContain('indexed_at >= to_timestamp($3)');
      expect(d.params).toEqual([CHAIN, 99, 1797066000]);
    }
  });
});
