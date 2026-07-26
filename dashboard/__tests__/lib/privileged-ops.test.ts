import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  pollPrivilegedOpWatches,
  rowToWatch,
  eventsForWatch,
  PRIVILEGED_OP_EVENTS,
  MAX_BLOCKS_PER_POLL,
  type PrivilegedOpWatch,
} from '@/lib/privileged-ops';

const TIP = 8192;
const CONFIRMED_TIP = TIP - 2; // CONFIRMATIONS = 2

const UPGRADED_TOPIC0 =
  '0xbc7cd75a20ee27fd9adebab32041f755214dbc6bffa90cc0225b39da2e5c2d3b';
const OWNERSHIP_TRANSFERRED_TOPIC0 =
  '0x8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e0';

function watchRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    address: '0x' + 'a'.repeat(40),
    op_type: 'proxy_upgrade',
    topic0: null,
    event_signature: null,
    label: 'Core bridge proxy',
    chain_id: 50,
    severity: 'critical',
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
    topics: [UPGRADED_TOPIC0],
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
    if (sql.includes('SELECT') && sql.includes('FROM skynet.privileged_op_watches')) {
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

describe('PRIVILEGED_OP_EVENTS registry', () => {
  it('derives the well-known topic0 for Upgraded(address) (EIP-1967)', () => {
    const upgraded = PRIVILEGED_OP_EVENTS.proxy_upgrade.find(
      (e) => e.signature === 'Upgraded(address)'
    );
    expect(upgraded?.topic0).toBe(UPGRADED_TOPIC0);
  });

  it('derives the well-known topic0 for OwnershipTransferred(address,address)', () => {
    const transferred = PRIVILEGED_OP_EVENTS.owner_change.find(
      (e) => e.signature === 'OwnershipTransferred(address,address)'
    );
    expect(transferred?.topic0).toBe(OWNERSHIP_TRANSFERRED_TOPIC0);
  });

  it('covers all four standard op classes and leaves param_update empty', () => {
    expect(PRIVILEGED_OP_EVENTS.proxy_upgrade.length).toBeGreaterThan(0);
    expect(PRIVILEGED_OP_EVENTS.owner_change.length).toBeGreaterThan(0);
    expect(PRIVILEGED_OP_EVENTS.admin_change.length).toBeGreaterThan(0);
    expect(PRIVILEGED_OP_EVENTS.signer_change.length).toBeGreaterThan(0);
    expect(PRIVILEGED_OP_EVENTS.param_update).toHaveLength(0);
  });
});

describe('pollPrivilegedOpWatches', () => {
  let ctx: MockCtx;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('scans all standard topics of the op class and fires one alert per log', async () => {
    ctx = makeCtx([watchRow()], (method) =>
      method === 'eth_blockNumber'
        ? rpcOk('0x' + TIP.toString(16))
        : rpcOk([makeLog()])
    );

    const summary = await pollPrivilegedOpWatches({
      queryFn: ctx.queryFn,
      fetchImpl: ctx.fetchImpl as any,
      fireFn: ctx.fireFn,
      rpcUrlForChain: urlForChain,
    });

    expect(summary.activeWatches).toBe(1);
    expect(summary.logsMatched).toBe(1);
    expect(summary.alertsFired).toBe(1);
    expect(summary.errored).toBe(0);

    // eth_getLogs filter carries the whole EIP-1967 topic set (OR semantics)
    const getLogsCall = ctx.fetchImpl.mock.calls
      .map((c: any) => JSON.parse(c[1].body))
      .find((b: any) => b.method === 'eth_getLogs')!;
    expect(getLogsCall.params[0].address).toBe('0x' + 'a'.repeat(40));
    expect(getLogsCall.params[0].fromBlock).toBe('0x' + (8101).toString(16));
    expect(getLogsCall.params[0].toBlock).toBe('0x' + CONFIRMED_TIP.toString(16));
    expect(getLogsCall.params[0].topics[0]).toEqual(
      PRIVILEGED_OP_EVENTS.proxy_upgrade.map((e) => e.topic0)
    );

    const fired = ctx.fireFn.mock.calls[0]![0];
    expect(fired).toMatchObject({
      watchId: 1,
      label: 'Core bridge proxy',
      address: '0x' + 'a'.repeat(40),
      opType: 'proxy_upgrade',
      eventSignature: 'Upgraded(address)', // resolved from log.topics[0]
      severity: 'critical',
      txHash: '0x' + 'c'.repeat(64),
      logIndex: 3,
      blockNumber: 0x1ff0,
    });

    // cursor advanced to the scanned tip, error state cleared
    const cursorUpdate = ctx.updates.find((u) => u.sql.includes('last_checked_block'));
    expect(cursorUpdate!.params).toEqual([1, CONFIRMED_TIP, 1]);
  });

  it('scans only the custom topic for a param_update watch', async () => {
    const custom = '0x' + 'e'.repeat(64);
    ctx = makeCtx(
      [watchRow({
        op_type: 'param_update',
        topic0: custom,
        event_signature: 'MinStakeUpdated(uint256)',
      })],
      (method) =>
        method === 'eth_blockNumber' ? rpcOk('0x' + TIP.toString(16)) : rpcOk([makeLog({ topics: [custom] })])
    );

    const summary = await pollPrivilegedOpWatches({
      queryFn: ctx.queryFn,
      fetchImpl: ctx.fetchImpl as any,
      fireFn: ctx.fireFn,
      rpcUrlForChain: urlForChain,
    });

    expect(summary.alertsFired).toBe(1);
    const getLogsCall = ctx.fetchImpl.mock.calls
      .map((c: any) => JSON.parse(c[1].body))
      .find((b: any) => b.method === 'eth_getLogs')!;
    expect(getLogsCall.params[0].topics[0]).toEqual([custom]);

    const fired = ctx.fireFn.mock.calls[0]![0];
    expect(fired.opType).toBe('param_update');
    expect(fired.eventSignature).toBe('MinStakeUpdated(uint256)');
  });

  it('marks a topic-less param_update watch errored without any RPC scan', async () => {
    // Only reachable via manual DB edits — the API and the DB CHECK both
    // require a topic for param_update. The poller degrades, not crashes.
    ctx = makeCtx([watchRow({ op_type: 'param_update' })], (method) =>
      method === 'eth_blockNumber' ? rpcOk('0x' + TIP.toString(16)) : rpcOk([])
    );

    const summary = await pollPrivilegedOpWatches({
      queryFn: ctx.queryFn,
      fetchImpl: ctx.fetchImpl as any,
      fireFn: ctx.fireFn,
      rpcUrlForChain: urlForChain,
    });

    expect(summary.errored).toBe(1);
    expect(ctx.fireFn).not.toHaveBeenCalled();
    const methods = ctx.fetchImpl.mock.calls.map((c: any) => JSON.parse(c[1].body).method);
    expect(methods).not.toContain('eth_getLogs');
    const errUpdate = ctx.updates.find((u) => u.sql.includes('consecutive_failures + 1'));
    expect(String(errUpdate!.params[1])).toContain('no event topics');
  });

  it('marks the watch errored on RPC 502 and does not advance the cursor', async () => {
    ctx = makeCtx([watchRow()], (method) =>
      method === 'eth_blockNumber' ? rpcOk('0x' + TIP.toString(16)) : { status: 502 }
    );

    const summary = await pollPrivilegedOpWatches({
      queryFn: ctx.queryFn,
      fetchImpl: ctx.fetchImpl as any,
      fireFn: ctx.fireFn,
      rpcUrlForChain: urlForChain,
    });

    expect(summary.errored).toBe(1);
    expect(summary.alertsFired).toBe(0);
    expect(ctx.fireFn).not.toHaveBeenCalled();

    const errUpdate = ctx.updates.find((u) => u.sql.includes('consecutive_failures + 1'));
    expect(String(errUpdate!.params[1])).toContain('HTTP 502');
    // cursor untouched — the same range is retried next cycle
    expect(ctx.updates.find((u) => u.sql.includes('last_checked_block'))).toBeUndefined();
  });

  it('marks watches errored when eth_blockNumber fails (RPC unreachable)', async () => {
    ctx = makeCtx([watchRow()], () => ({ status: 403 }));

    const summary = await pollPrivilegedOpWatches({
      queryFn: ctx.queryFn,
      fetchImpl: ctx.fetchImpl as any,
      fireFn: ctx.fireFn,
      rpcUrlForChain: urlForChain,
    });

    expect(summary.errored).toBe(1);
    expect(ctx.fireFn).not.toHaveBeenCalled();
    expect(ctx.updates.some((u) => u.sql.includes('consecutive_failures + 1'))).toBe(true);
  });

  it('marks watches on unsupported chains errored without any RPC call', async () => {
    ctx = makeCtx([watchRow({ chain_id: 999 })]);

    const summary = await pollPrivilegedOpWatches({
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

  it('caps the scan range at MAX_BLOCKS_PER_POLL for lagging watches', async () => {
    ctx = makeCtx([watchRow({ last_checked_block: 100 })], (method) =>
      method === 'eth_blockNumber' ? rpcOk('0x' + TIP.toString(16)) : rpcOk([])
    );

    await pollPrivilegedOpWatches({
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
  });

  it('sanitises hostile log fields before firing', async () => {
    ctx = makeCtx([watchRow()], (method) =>
      method === 'eth_blockNumber'
        ? rpcOk('0x' + TIP.toString(16))
        : rpcOk([makeLog({ transactionHash: '<script>alert(1)</script>', logIndex: 'not-hex', blockNumber: null })])
    );

    await pollPrivilegedOpWatches({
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

  it('returns tableMissing when migration 146 is not applied', async () => {
    const queryFn = vi.fn(async () => {
      throw new Error('relation "skynet.privileged_op_watches" does not exist');
    });

    const summary = await pollPrivilegedOpWatches({ queryFn });
    expect(summary.tableMissing).toBe(true);
    expect(summary.activeWatches).toBe(0);
  });

  it('isolates a failing watch so other watches still poll', async () => {
    const rows = [
      watchRow({ id: 1 }),
      watchRow({ id: 2, label: 'second', address: '0x' + 'd'.repeat(40) }),
    ];
    ctx = makeCtx(rows, (method, params) => {
      if (method === 'eth_blockNumber') return rpcOk('0x' + TIP.toString(16));
      if (params[0].address === '0x' + 'a'.repeat(40)) return { status: 500 };
      return rpcOk([makeLog()]);
    });

    const summary = await pollPrivilegedOpWatches({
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

describe('rowToWatch / eventsForWatch', () => {
  it('maps snake_case rows to the PrivilegedOpWatch shape', () => {
    const w: PrivilegedOpWatch = rowToWatch(watchRow({ topic0: '0x' + 'E'.repeat(64) }));
    expect(w.id).toBe(1);
    expect(w.opType).toBe('proxy_upgrade');
    expect(w.chainId).toBe(50);
    expect(w.lastCheckedBlock).toBe(8100);
    expect(w.topic0).toBe('0x' + 'e'.repeat(64)); // lowercased for topic matching
    expect(w.severity).toBe('critical');
  });

  it('returns the standard event set for topic-less watches, the custom topic otherwise', () => {
    const standard = rowToWatch(watchRow({ op_type: 'signer_change' }));
    expect(eventsForWatch(standard)).toEqual(PRIVILEGED_OP_EVENTS.signer_change);

    const custom = rowToWatch(watchRow({
      op_type: 'param_update',
      topic0: '0x' + 'e'.repeat(64),
      event_signature: 'MinStakeUpdated(uint256)',
    }));
    expect(eventsForWatch(custom)).toEqual([
      { signature: 'MinStakeUpdated(uint256)', topic0: '0x' + 'e'.repeat(64) },
    ]);
  });
});
