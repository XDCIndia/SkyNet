import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  pollContractWatches,
  rowToWatch,
  rpcUrlForChain,
  MAX_BLOCKS_PER_POLL,
  type ContractWatch,
} from '@/lib/contract-watches';
import { env } from '@/lib/env';

const TIP = 8192;
const CONFIRMED_TIP = TIP - 2; // CONFIRMATIONS = 2

function watchRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    address: '0x' + 'a'.repeat(40),
    topic0: '0x' + 'b'.repeat(64),
    event_signature: 'Transfer(address,address,uint256)',
    label: 'USDT transfers',
    chain_id: 50,
    severity: 'warning',
    is_active: true,
    last_checked_block: 8100,
    last_match_at: null,
    last_error: null,
    consecutive_failures: 0,
    created_at: '2026-07-26T00:00:00Z',
    updated_at: '2026-07-26T00:00:00Z',
    ...overrides,
  };
}

function makeLog(overrides: Record<string, unknown> = {}) {
  return {
    transactionHash: '0x' + 'c'.repeat(64),
    logIndex: '0x3',
    blockNumber: '0x1ff0',
    ...overrides,
  };
}

interface MockCtx {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  queryFn: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fetchImpl: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fireFn: any;
  updates: Array<{ sql: string; params: unknown[] }>;
}

function makeCtx(
  rows: any[],
  rpcHandler: (method: string, params: any[]) => { status?: number; body?: unknown } = () => ({
    body: { jsonrpc: '2.0', id: 1, result: null },
  })
): MockCtx {
  const updates: Array<{ sql: string; params: unknown[] }> = [];
  const queryFn = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('SELECT') && sql.includes('FROM skynet.contract_watches')) {
      return { rows };
    }
    updates.push({ sql, params });
    return { rows: [] };
  });
  const fetchImpl = vi.fn(async (_url: any, init: any) => {
    const { method, params } = JSON.parse(init.body);
    const { status = 200, body } = rpcHandler(method, params);
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  const fireFn = vi.fn(async () => 42);
  return { queryFn, fetchImpl, fireFn, updates };
}

const rpcOk = (result: unknown) => ({ body: { jsonrpc: '2.0', id: 1, result } });

const urlForChain = (chainId: number) =>
  chainId === 50 ? 'https://rpc.example.com' : chainId === 51 ? 'https://apothem.example.com' : null;

describe('pollContractWatches', () => {
  let ctx: MockCtx;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('fires one alert per matching log and advances the cursor', async () => {
    ctx = makeCtx([watchRow()], (method) =>
      method === 'eth_blockNumber'
        ? rpcOk('0x' + TIP.toString(16))
        : rpcOk([makeLog()])
    );

    const summary = await pollContractWatches({
      queryFn: ctx.queryFn,
      fetchImpl: ctx.fetchImpl as any,
      fireFn: ctx.fireFn,
      rpcUrlForChain: urlForChain,
    });

    expect(summary.activeWatches).toBe(1);
    expect(summary.logsMatched).toBe(1);
    expect(summary.alertsFired).toBe(1);
    expect(summary.errored).toBe(0);

    expect(ctx.fireFn).toHaveBeenCalledTimes(1);
    const fired = ctx.fireFn.mock.calls[0]![0];
    expect(fired).toMatchObject({
      watchId: 1,
      label: 'USDT transfers',
      address: '0x' + 'a'.repeat(40),
      eventSignature: 'Transfer(address,address,uint256)',
      severity: 'warning',
      txHash: '0x' + 'c'.repeat(64),
      logIndex: 3,
      blockNumber: 0x1ff0,
    });

    // eth_getLogs scanned (last_checked_block, confirmed tip]
    const getLogsCall = ctx.fetchImpl.mock.calls
      .map((c: any) => JSON.parse(c[1].body))
      .find((b: any) => b.method === 'eth_getLogs')!;
    expect(getLogsCall.params[0]).toMatchObject({
      address: '0x' + 'a'.repeat(40),
      fromBlock: '0x' + (8101).toString(16),
      toBlock: '0x' + CONFIRMED_TIP.toString(16),
      topics: ['0x' + 'b'.repeat(64)],
    });

    // cursor advanced to the scanned tip, error state cleared
    const cursorUpdate = ctx.updates.find((u) => u.sql.includes('last_checked_block'));
    expect(cursorUpdate).toBeDefined();
    expect(cursorUpdate!.params).toEqual([1, CONFIRMED_TIP, 1]);
  });

  it('marks the watch errored on RPC 502 and does not advance the cursor', async () => {
    ctx = makeCtx([watchRow()], (method) =>
      method === 'eth_blockNumber' ? rpcOk('0x' + TIP.toString(16)) : { status: 502 }
    );

    const summary = await pollContractWatches({
      queryFn: ctx.queryFn,
      fetchImpl: ctx.fetchImpl as any,
      fireFn: ctx.fireFn,
      rpcUrlForChain: urlForChain,
    });

    expect(summary.errored).toBe(1);
    expect(summary.alertsFired).toBe(0);
    expect(ctx.fireFn).not.toHaveBeenCalled();

    const errUpdate = ctx.updates.find((u) => u.sql.includes('consecutive_failures + 1'));
    expect(errUpdate).toBeDefined();
    expect(String(errUpdate!.params[1])).toContain('HTTP 502');
    // cursor untouched — the same range is retried next cycle
    expect(ctx.updates.find((u) => u.sql.includes('last_checked_block'))).toBeUndefined();
  });

  it('marks watches errored when eth_blockNumber fails (RPC unreachable)', async () => {
    ctx = makeCtx([watchRow()], () => ({ status: 403 }));

    const summary = await pollContractWatches({
      queryFn: ctx.queryFn,
      fetchImpl: ctx.fetchImpl as any,
      fireFn: ctx.fireFn,
      rpcUrlForChain: urlForChain,
    });

    expect(summary.errored).toBe(1);
    expect(ctx.fireFn).not.toHaveBeenCalled();
    expect(ctx.updates.some((u) => u.sql.includes('consecutive_failures + 1'))).toBe(true);
    // eth_getLogs never attempted without a chain tip
    const methods = ctx.fetchImpl.mock.calls.map((c: any) => JSON.parse(c[1].body).method);
    expect(methods).not.toContain('eth_getLogs');
  });

  it('marks watches on unsupported chains errored without any RPC call', async () => {
    ctx = makeCtx([watchRow({ chain_id: 999 })]);

    const summary = await pollContractWatches({
      queryFn: ctx.queryFn,
      fetchImpl: ctx.fetchImpl as any,
      fireFn: ctx.fireFn,
      rpcUrlForChain: urlForChain,
    });

    expect(summary.errored).toBe(1);
    expect(ctx.fetchImpl).not.toHaveBeenCalled();
    const errUpdate = ctx.updates.find((u) => u.sql.includes('consecutive_failures + 1'));
    expect(String(errUpdate!.params[1])).toContain('unsupported chain_id');
  });

  it('does nothing (but clears the errored state) when already at the tip', async () => {
    ctx = makeCtx([watchRow({ last_checked_block: CONFIRMED_TIP, last_error: 'HTTP 502', consecutive_failures: 3 })],
      (method) => method === 'eth_blockNumber' ? rpcOk('0x' + TIP.toString(16)) : rpcOk([]));

    const summary = await pollContractWatches({
      queryFn: ctx.queryFn,
      fetchImpl: ctx.fetchImpl as any,
      fireFn: ctx.fireFn,
      rpcUrlForChain: urlForChain,
    });

    expect(summary.errored).toBe(0);
    const methods = ctx.fetchImpl.mock.calls.map((c: any) => JSON.parse(c[1].body).method);
    expect(methods).not.toContain('eth_getLogs');
    // prior errored state cleared
    expect(ctx.updates.some((u) => u.sql.includes('last_error = NULL'))).toBe(true);
  });

  it('caps the scan range at MAX_BLOCKS_PER_POLL for lagging watches', async () => {
    ctx = makeCtx([watchRow({ last_checked_block: 100 })], (method) =>
      method === 'eth_blockNumber' ? rpcOk('0x' + TIP.toString(16)) : rpcOk([])
    );

    await pollContractWatches({
      queryFn: ctx.queryFn,
      fetchImpl: ctx.fetchImpl as any,
      fireFn: ctx.fireFn,
      rpcUrlForChain: urlForChain,
    });

    const getLogsCall = ctx.fetchImpl.mock.calls
      .map((c: any) => JSON.parse(c[1].body))
      .find((b: any) => b.method === 'eth_getLogs')!;
    expect(getLogsCall.params[0].fromBlock).toBe('0x' + (101).toString(16));
    expect(getLogsCall.params[0].toBlock).toBe('0x' + (101 + MAX_BLOCKS_PER_POLL - 1).toString(16));

    // cursor advanced only to the scanned range end, not the tip
    const cursorUpdate = ctx.updates.find((u) => u.sql.includes('last_checked_block'));
    expect(cursorUpdate!.params[1]).toBe(101 + MAX_BLOCKS_PER_POLL - 1);
  });

  it('backfills only a short window for a brand-new watch (null cursor)', async () => {
    ctx = makeCtx([watchRow({ last_checked_block: null })], (method) =>
      method === 'eth_blockNumber' ? rpcOk('0x' + TIP.toString(16)) : rpcOk([])
    );

    await pollContractWatches({
      queryFn: ctx.queryFn,
      fetchImpl: ctx.fetchImpl as any,
      fireFn: ctx.fireFn,
      rpcUrlForChain: urlForChain,
    });

    const getLogsCall = ctx.fetchImpl.mock.calls
      .map((c: any) => JSON.parse(c[1].body))
      .find((b: any) => b.method === 'eth_getLogs')!;
    // INITIAL_BACKFILL_BLOCKS = 100 → from = confirmed tip - 99
    expect(getLogsCall.params[0].fromBlock).toBe('0x' + (CONFIRMED_TIP - 99).toString(16));
    expect(getLogsCall.params[0].toBlock).toBe('0x' + CONFIRMED_TIP.toString(16));
  });

  it('sanitises hostile log fields before firing', async () => {
    ctx = makeCtx([watchRow()], (method) =>
      method === 'eth_blockNumber'
        ? rpcOk('0x' + TIP.toString(16))
        : rpcOk([makeLog({ transactionHash: '<script>alert(1)</script>', logIndex: 'not-hex', blockNumber: null })])
    );

    await pollContractWatches({
      queryFn: ctx.queryFn,
      fetchImpl: ctx.fetchImpl as any,
      fireFn: ctx.fireFn,
      rpcUrlForChain: urlForChain,
    });

    const fired = ctx.fireFn.mock.calls[0]![0];
    expect(fired.txHash).toBe('unknown');
    expect(fired.logIndex).toBe(0);
    expect(fired.blockNumber).toBe(CONFIRMED_TIP); // falls back to scanned range end
  });

  it('returns tableMissing when migration 119 is not applied', async () => {
    const queryFn = vi.fn(async () => {
      throw new Error('relation "skynet.contract_watches" does not exist');
    });

    // #970: fireFn is a required PollDeps field — this poll never reaches
    // it (queryFn throws before any watch is fired), but the call must still
    // satisfy the type.
    const summary = await pollContractWatches({ queryFn, fireFn: vi.fn() });
    expect(summary.tableMissing).toBe(true);
    expect(summary.activeWatches).toBe(0);
  });

  it('isolates a failing watch so other watches still poll', async () => {
    const rows = [watchRow({ id: 1 }), watchRow({ id: 2, label: 'second' })];
    ctx = makeCtx(rows, (method, params) => {
      if (method === 'eth_blockNumber') return rpcOk('0x' + TIP.toString(16));
      // watch 1's address ends in 'aa', watch 2 errors
      const address = params[0].address;
      if (address === '0x' + 'a'.repeat(40)) return { status: 500 };
      return rpcOk([makeLog()]);
    });
    rows[1]!.address = '0x' + 'd'.repeat(40);

    const summary = await pollContractWatches({
      queryFn: ctx.queryFn,
      fetchImpl: ctx.fetchImpl as any,
      fireFn: ctx.fireFn,
      rpcUrlForChain: urlForChain,
    });

    expect(summary.errored).toBe(1);
    expect(summary.logsMatched).toBe(1);
    expect(ctx.fireFn).toHaveBeenCalledTimes(1);
    expect(ctx.fireFn.mock.calls[0]![0].watchId).toBe(2);
  });
});

describe('rowToWatch', () => {
  it('maps snake_case rows to the ContractWatch shape', () => {
    const w: ContractWatch = rowToWatch(watchRow({ topic0: '0x' + 'B'.repeat(64) }));
    expect(w.id).toBe(1);
    expect(w.chainId).toBe(50);
    expect(w.lastCheckedBlock).toBe(8100);
    expect(w.topic0).toBe('0x' + 'b'.repeat(64)); // lowercased for topic matching
    expect(w.isActive).toBe(true);
  });
});

describe('rpcUrlForChain (#495 chain registry)', () => {
  it('resolves registry chains through their configured env keys', () => {
    expect(rpcUrlForChain(50)).toBe(env.XDC_RPC_URL);
    expect(rpcUrlForChain(51)).toBe(env.XDC_APOTHEM_RPC_URL);
  });

  it('returns null for registry chains without an RPC env key (devnet)', () => {
    expect(rpcUrlForChain(5151)).toBeNull();
  });

  it('returns null for unknown chains — no hardcoded allowlist, never throws', () => {
    expect(rpcUrlForChain(1)).toBeNull();
    expect(rpcUrlForChain(999999)).toBeNull();
  });
});
