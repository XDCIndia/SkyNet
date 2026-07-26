import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  pollBridgeWatches,
  rowToBridgeWatch,
  parityRatio,
  isBreach,
  TOTAL_SUPPLY_SELECTOR,
  type BridgeWatch,
} from '@/lib/bridge-invariants';

const LOCK_ADDR = '0x' + 'a'.repeat(40);
const MINT_ADDR = '0x' + 'b'.repeat(40);

const u256 = (n: bigint) => '0x' + n.toString(16).padStart(64, '0');

function watchRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    label: 'XDC Bridge',
    asset: 'USDT',
    lock_chain_id: 50,
    lock_address: LOCK_ADDR,
    lock_calldata: '0xdeadbeef',
    mint_chain_id: 51,
    mint_address: MINT_ADDR,
    mint_calldata: TOTAL_SUPPLY_SELECTOR,
    tolerance_pct: 0,
    severity: 'critical',
    is_active: true,
    last_locked: null,
    last_minted: null,
    last_ratio: null,
    last_checked_at: null,
    last_error: null,
    consecutive_failures: 0,
    created_at: '2026-07-26T00:00:00Z',
    updated_at: '2026-07-26T00:00:00Z',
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
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  resolveFn: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  recordParityFn: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  recordBreachFn: any;
  updates: Array<{ sql: string; params: unknown[] }>;
}

/**
 * rpcHandler receives the eth_call target address and returns the uint256
 * result (or a raw JSON-RPC body / HTTP status for failure injection).
 */
function makeCtx(
  rows: any[],
  rpcHandler: (to: string) => { status?: number; body?: unknown }
): MockCtx {
  const updates: Array<{ sql: string; params: unknown[] }> = [];
  const queryFn = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('SELECT') && sql.includes('FROM skynet.bridge_watches')) {
      return { rows };
    }
    updates.push({ sql, params });
    return { rows: [] };
  });
  const fetchImpl = vi.fn(async (_url: any, init: any) => {
    const { method, params } = JSON.parse(init.body);
    expect(method).toBe('eth_call');
    const { status = 200, body } = rpcHandler(params[0].to);
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  const fireFn = vi.fn(async () => 42);
  const resolveFn = vi.fn(async () => 0);
  const recordParityFn = vi.fn();
  const recordBreachFn = vi.fn();
  return { queryFn, fetchImpl, fireFn, resolveFn, recordParityFn, recordBreachFn, updates };
}

const rpcOk = (result: unknown) => ({ body: { jsonrpc: '2.0', id: 1, result } });

function callDeps(ctx: MockCtx) {
  return {
    queryFn: ctx.queryFn,
    fetchImpl: ctx.fetchImpl as any,
    fireFn: ctx.fireFn,
    resolveFn: ctx.resolveFn,
    recordParityFn: ctx.recordParityFn,
    recordBreachFn: ctx.recordBreachFn,
    rpcUrlForChain: (chainId: number) =>
      chainId === 50 ? 'https://rpc.example.com' : chainId === 51 ? 'https://apothem.example.com' : null,
  };
}

describe('parityRatio', () => {
  it('returns 1 at exact parity', () => {
    expect(parityRatio(1000n, 1000n)).toBe(1);
  });

  it('returns minted / locked with 6-decimal precision', () => {
    expect(parityRatio(2000n, 2001n)).toBeCloseTo(1.0005, 6);
  });

  it('handles full uint256 ranges without float overflow', () => {
    const max = 2n ** 256n - 1n;
    expect(parityRatio(max, max)).toBe(1);
    // max / 2n rounds down, and the ratio is floored to 6 decimals.
    expect(parityRatio(max, max / 2n)).toBe(0.499999);
  });

  it('returns 1 when both sides are zero (empty bridge is at parity)', () => {
    expect(parityRatio(0n, 0n)).toBe(1);
  });

  it('returns Infinity for minted supply with zero locked collateral', () => {
    expect(parityRatio(0n, 1n)).toBe(Infinity);
  });
});

describe('isBreach', () => {
  it('accepts deviations inside the tolerance band', () => {
    expect(isBreach(1.004, 0.5)).toBe(false);
    expect(isBreach(0.996, 0.5)).toBe(false);
  });

  it('flags deviations outside the tolerance band', () => {
    expect(isBreach(1.006, 0.5)).toBe(true);
    expect(isBreach(0.994, 0.5)).toBe(true);
  });

  it('requires exact parity at zero tolerance', () => {
    expect(isBreach(1, 0)).toBe(false);
    expect(isBreach(1.000001, 0)).toBe(true);
  });

  it('treats Infinity and NaN as breaches', () => {
    expect(isBreach(Infinity, 100)).toBe(true);
    expect(isBreach(NaN, 100)).toBe(true);
  });
});

describe('rowToBridgeWatch', () => {
  it('maps a DB row to a BridgeWatch', () => {
    const w: BridgeWatch = rowToBridgeWatch(
      watchRow({ last_locked: '1000', last_minted: '1001', last_ratio: 1.001 })
    );
    expect(w).toMatchObject({
      id: 1,
      label: 'XDC Bridge',
      asset: 'USDT',
      lockChainId: 50,
      lockAddress: LOCK_ADDR,
      lockCalldata: '0xdeadbeef',
      mintChainId: 51,
      mintAddress: MINT_ADDR,
      mintCalldata: TOTAL_SUPPLY_SELECTOR,
      tolerancePct: 0,
      severity: 'critical',
      isActive: true,
      lastLocked: '1000',
      lastMinted: '1001',
      lastRatio: 1.001,
      consecutiveFailures: 0,
    });
  });
});

describe('pollBridgeWatches', () => {
  let ctx: MockCtx;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('records the sample without firing when parity holds', async () => {
    ctx = makeCtx([watchRow()], (to) =>
      rpcOk(u256(to === LOCK_ADDR ? 1_000_000n : 1_000_000n))
    );

    const summary = await pollBridgeWatches(callDeps(ctx));

    expect(summary).toMatchObject({
      activeWatches: 1,
      checked: 1,
      breaches: 0,
      alertsFired: 0,
      errored: 0,
    });
    expect(ctx.fireFn).not.toHaveBeenCalled();
    expect(ctx.resolveFn).toHaveBeenCalledWith(1);
    expect(ctx.recordParityFn).toHaveBeenCalledWith('XDC Bridge', 1);

    const sample = ctx.updates.find((u) => u.sql.includes('last_locked'));
    expect(sample?.params).toEqual([1, '1000000', '1000000', 1]);
  });

  it('fires a bridge_invariant alert when minted exceeds locked beyond tolerance', async () => {
    ctx = makeCtx([watchRow({ tolerance_pct: 0.5 })], (to) =>
      rpcOk(u256(to === LOCK_ADDR ? 1_000_000n : 1_010_000n))
    );

    const summary = await pollBridgeWatches(callDeps(ctx));

    expect(summary).toMatchObject({ checked: 1, breaches: 1, alertsFired: 1, errored: 0 });
    expect(ctx.recordBreachFn).toHaveBeenCalledWith('XDC Bridge');
    expect(ctx.fireFn).toHaveBeenCalledTimes(1);
    expect(ctx.fireFn.mock.calls[0]![0]).toMatchObject({
      bridgeId: 1,
      label: 'XDC Bridge',
      asset: 'USDT',
      locked: '1000000',
      minted: '1010000',
      ratio: 1.01,
      tolerancePct: 0.5,
      severity: 'critical',
    });
    expect(ctx.resolveFn).not.toHaveBeenCalled();
  });

  it('tolerates deviations inside the band', async () => {
    ctx = makeCtx([watchRow({ tolerance_pct: 2 })], (to) =>
      rpcOk(u256(to === LOCK_ADDR ? 1_000_000n : 1_010_000n))
    );

    const summary = await pollBridgeWatches(callDeps(ctx));

    expect(summary.breaches).toBe(0);
    expect(ctx.fireFn).not.toHaveBeenCalled();
  });

  it('treats minted supply with zero locked collateral as a breach', async () => {
    ctx = makeCtx([watchRow()], (to) =>
      rpcOk(u256(to === LOCK_ADDR ? 0n : 5n))
    );

    const summary = await pollBridgeWatches(callDeps(ctx));

    expect(summary.breaches).toBe(1);
    const fired = ctx.fireFn.mock.calls[0]![0];
    expect(fired.ratio).toBe(Infinity);
    // Infinity is not representable in the DOUBLE PRECISION sample column.
    const sample = ctx.updates.find((u) => u.sql.includes('last_locked'));
    expect(sample?.params).toEqual([1, '0', '5', null]);
  });

  it('accepts zero locked and zero minted as parity', async () => {
    ctx = makeCtx([watchRow()], () => rpcOk(u256(0n)));

    const summary = await pollBridgeWatches(callDeps(ctx));

    expect(summary.breaches).toBe(0);
    expect(ctx.fireFn).not.toHaveBeenCalled();
  });

  it('counts resolved alerts when parity returns to the band', async () => {
    ctx = makeCtx([watchRow()], () => rpcOk(u256(1_000_000n)));
    ctx.resolveFn.mockResolvedValueOnce(2);

    const summary = await pollBridgeWatches(callDeps(ctx));

    expect(summary.resolved).toBe(2);
  });

  it('marks the watch errored when the lock-side RPC fails and keeps polling other watches', async () => {
    const lock2 = '0x' + 'c'.repeat(40);
    ctx = makeCtx(
      [watchRow(), watchRow({ id: 2, label: 'Second Bridge', lock_address: lock2 })],
      (to) => (to === LOCK_ADDR ? { status: 502, body: 'Bad Gateway' } : rpcOk(u256(100n)))
    );

    const summary = await pollBridgeWatches(callDeps(ctx));

    expect(summary.activeWatches).toBe(2);
    expect(summary.errored).toBe(1);
    expect(summary.checked).toBe(1);

    const errUpdate = ctx.updates.find((u) => u.sql.includes('last_error = $2'));
    expect(errUpdate?.params[0]).toBe(1);
    expect(String(errUpdate?.params[1])).toContain('lock-side eth_call failed');
  });

  it('marks the watch errored on a malformed uint256 result', async () => {
    ctx = makeCtx([watchRow()], () => rpcOk('0xnothex'));

    const summary = await pollBridgeWatches(callDeps(ctx));

    expect(summary.errored).toBe(1);
    expect(ctx.fireFn).not.toHaveBeenCalled();
    const errUpdate = ctx.updates.find((u) => u.sql.includes('last_error = $2'));
    expect(String(errUpdate?.params[1])).toContain('invalid_uint256_result');
  });

  it('marks the watch errored on an unsupported chain id', async () => {
    ctx = makeCtx([watchRow({ mint_chain_id: 999 })], () => rpcOk(u256(1n)));

    const summary = await pollBridgeWatches(callDeps(ctx));

    expect(summary.errored).toBe(1);
    const errUpdate = ctx.updates.find((u) => u.sql.includes('last_error = $2'));
    expect(String(errUpdate?.params[1])).toContain('unsupported chain_id');
  });

  it('idles quietly when the bridge_watches table is missing', async () => {
    const queryFn = vi.fn(async () => {
      throw new Error('relation "skynet.bridge_watches" does not exist');
    });
    const summary = await pollBridgeWatches({ queryFn });

    expect(summary.tableMissing).toBe(true);
    expect(summary.activeWatches).toBe(0);
  });

  it('rethrows nothing when a fireFn failure occurs — the sample is kept', async () => {
    ctx = makeCtx([watchRow()], (to) =>
      rpcOk(u256(to === LOCK_ADDR ? 100n : 200n))
    );
    ctx.fireFn.mockRejectedValueOnce(new Error('db down'));

    const summary = await pollBridgeWatches(callDeps(ctx));

    expect(summary.breaches).toBe(1);
    expect(summary.alertsFired).toBe(0);
    expect(summary.errored).toBe(0);
    expect(ctx.updates.some((u) => u.sql.includes('last_locked'))).toBe(true);
  });
});
