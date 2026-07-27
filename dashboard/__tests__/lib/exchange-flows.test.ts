import { describe, it, expect, vi } from 'vitest';
import {
  pollExchangeFlows,
  rowToExchangeWallet,
  rowToDormancyWatch,
  computeReserveDropPct,
  classifyTxFlows,
  dormancyVerdict,
  MAX_BLOCKS_PER_SCAN,
  type ExchangeWallet,
  type DormancyWatch,
} from '@/lib/exchange-flows';

const EXCHANGE = `0x${'e'.repeat(40)}`;
const WHALE_A = `0x${'a'.repeat(40)}`;
const WHALE_B = `0x${'b'.repeat(40)}`;
const DORMANT = `0x${'d'.repeat(40)}`;
const TX1 = `0x${'1'.repeat(64)}`;
const TX2 = `0x${'2'.repeat(64)}`;

const XDC = (n: number) => BigInt(n) * 10n ** 18n;
const DEFAULT_THRESHOLD = XDC(100_000).toString(10);

// ─── Fixtures ────────────────────────────────────────────────────────────────

function walletRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    address: EXCHANGE,
    label: 'Hot wallet 1',
    exchange: 'example-ex',
    chain_id: 50,
    reserve_drop_threshold_pct: '25',
    whale_threshold_wei: XDC(50_000).toString(10),
    severity: 'warning',
    is_active: true,
    last_balance_wei: null,
    last_balance_at: null,
    last_checked_block: null,
    last_error: null,
    consecutive_failures: 0,
    created_at: '2026-07-26T00:00:00Z',
    updated_at: '2026-07-26T00:00:00Z',
    ...overrides,
  };
}

function dormancyRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 7,
    address: DORMANT,
    label: 'Early investor',
    chain_id: 50,
    dormant_after_days: 90,
    min_amount_wei: '0',
    severity: 'warning',
    is_active: true,
    last_active_block: null,
    last_active_at: null,
    created_at: '2026-07-26T00:00:00Z',
    updated_at: '2026-07-26T00:00:00Z',
    ...overrides,
  };
}

interface ChainState {
  tip: number;
  balance: bigint;
  /** block number → transactions */
  blocks: Map<number, any[]>;
  /** RPC failures for eth_blockNumber / eth_getBalance when true */
  rpcDown?: boolean;
}

interface MockCtx {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  queryFn: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fetchImpl: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fireReserveFn: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fireWhaleFn: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fireDormancyFn: any;
  cursor: { value: number | null };
  insertedFlows: Set<string>;
  snapshots: unknown[][];
  walletUpdates: unknown[][];
  dormancyUpdates: unknown[][];
}

function makeCtx(
  walletRows: any[],
  dormancyRows: any[],
  chain: ChainState
): MockCtx {
  const cursor: { value: number | null } = { value: null };
  const insertedFlows = new Set<string>();
  const snapshots: unknown[][] = [];
  const walletUpdates: unknown[][] = [];
  const dormancyUpdates: unknown[][] = [];

  const queryFn = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM skynet.exchange_wallets')) return { rows: walletRows };
    if (sql.includes('FROM skynet.dormancy_watches') && sql.includes('SELECT')) {
      return { rows: dormancyRows };
    }
    if (sql.includes('FROM skynet.exchange_flow_state') && sql.includes('SELECT')) {
      return { rows: cursor.value != null ? [{ last_scanned_block: cursor.value }] : [] };
    }
    if (sql.includes('INTO skynet.exchange_flow_state')) {
      cursor.value = Number(params[1]);
      return { rows: [] };
    }
    if (sql.includes('UPDATE skynet.exchange_flow_state')) return { rows: [] };
    if (sql.includes('INTO skynet.whale_flow_events')) {
      const key = `${params[0]}:${params[1]}:${params[6]}`;
      if (insertedFlows.has(key)) return { rows: [] }; // ON CONFLICT DO NOTHING
      insertedFlows.add(key);
      return { rows: [{ id: insertedFlows.size }] };
    }
    if (sql.includes('INTO skynet.exchange_reserve_snapshots')) {
      snapshots.push(params);
      return { rows: [] };
    }
    if (sql.includes('UPDATE skynet.exchange_wallets')) {
      walletUpdates.push(params);
      return { rows: [] };
    }
    if (sql.includes('UPDATE skynet.dormancy_watches')) {
      dormancyUpdates.push(params);
      return { rows: [] };
    }
    return { rows: [] };
  });

  const fetchImpl = vi.fn(async (_url: any, init: any) => {
    const { method, params } = JSON.parse(init.body);
    let result: unknown = null;
    if (chain.rpcDown) {
      return new Response('bad gateway', { status: 502 });
    }
    switch (method) {
      case 'eth_blockNumber':
        result = `0x${chain.tip.toString(16)}`;
        break;
      case 'eth_getBalance':
        result = `0x${chain.balance.toString(16)}`;
        break;
      case 'eth_getBlockByNumber': {
        const n = Number.parseInt(String(params[0]), 16);
        result = { transactions: chain.blocks.get(n) ?? [] };
        break;
      }
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });

  return {
    queryFn,
    fetchImpl,
    fireReserveFn: vi.fn(async () => 101),
    fireWhaleFn: vi.fn(async () => 102),
    fireDormancyFn: vi.fn(async () => 103),
    cursor,
    insertedFlows,
    snapshots,
    walletUpdates,
    dormancyUpdates,
  };
}

const urlForChain = (chainId: number) =>
  chainId === 50 ? 'https://rpc.example.com' : null;

function deps(ctx: MockCtx, extra: Record<string, unknown> = {}) {
  return {
    queryFn: ctx.queryFn,
    fetchImpl: ctx.fetchImpl,
    fireReserveFn: ctx.fireReserveFn,
    fireWhaleFn: ctx.fireWhaleFn,
    fireDormancyFn: ctx.fireDormancyFn,
    rpcUrlForChain: urlForChain,
    defaultWhaleThresholdWei: DEFAULT_THRESHOLD,
    ...extra,
  };
}

function tx(overrides: Record<string, unknown> = {}) {
  return {
    hash: TX1,
    from: WHALE_A,
    to: WHALE_B,
    value: `0x${XDC(200_000).toString(16)}`,
    ...overrides,
  };
}

// ─── Pure helpers ────────────────────────────────────────────────────────────

describe('computeReserveDropPct', () => {
  it('returns null when there is no drop or the previous balance is zero', () => {
    expect(computeReserveDropPct('1000', '1000')).toBeNull();
    expect(computeReserveDropPct('1000', '1500')).toBeNull();
    expect(computeReserveDropPct('0', '0')).toBeNull();
  });

  it('computes the drop percentage in integer math', () => {
    expect(computeReserveDropPct('1000', '700')).toBe(30);
    expect(computeReserveDropPct('1000', '0')).toBe(100);
    expect(computeReserveDropPct(XDC(1_000_000).toString(), XDC(800_000).toString())).toBe(20);
  });

  it('returns null on malformed input', () => {
    expect(computeReserveDropPct('junk', '100')).toBeNull();
  });
});

describe('classifyTxFlows', () => {
  const wallets = new Map<string, ExchangeWallet>([
    ['0x' + 'e'.repeat(40), rowToExchangeWallet(walletRow())],
  ]);

  it('classifies transfers to a watched wallet as exchange inflow', () => {
    const flows = classifyTxFlows(tx({ to: EXCHANGE, value: `0x${XDC(60_000).toString(16)}` }), wallets, DEFAULT_THRESHOLD);
    expect(flows).toEqual([{ flowType: 'exchange_inflow', exchangeWalletId: 1 }]);
  });

  it('classifies transfers from a watched wallet as exchange outflow', () => {
    const flows = classifyTxFlows(tx({ from: EXCHANGE, value: `0x${XDC(60_000).toString(16)}` }), wallets, DEFAULT_THRESHOLD);
    expect(flows).toEqual([{ flowType: 'exchange_outflow', exchangeWalletId: 1 }]);
  });

  it('gates exchange flows on the wallet threshold', () => {
    const flows = classifyTxFlows(tx({ to: EXCHANGE, value: `0x${XDC(10_000).toString(16)}` }), wallets, DEFAULT_THRESHOLD);
    expect(flows).toEqual([]);
  });

  it('classifies other large transfers as whale_transfer', () => {
    const flows = classifyTxFlows(tx(), wallets, DEFAULT_THRESHOLD);
    expect(flows).toEqual([{ flowType: 'whale_transfer', exchangeWalletId: null }]);
  });

  it('ignores transfers below the default threshold and malformed txs', () => {
    expect(classifyTxFlows(tx({ value: `0x${XDC(10).toString(16)}` }), wallets, DEFAULT_THRESHOLD)).toEqual([]);
    expect(classifyTxFlows(tx({ value: '0x0' }), wallets, DEFAULT_THRESHOLD)).toEqual([]);
    expect(classifyTxFlows(tx({ value: 'not-hex' }), wallets, DEFAULT_THRESHOLD)).toEqual([]);
    expect(classifyTxFlows(null, wallets, DEFAULT_THRESHOLD)).toEqual([]);
  });

  it('records both directions when a tx moves between two watched wallets', () => {
    const other = rowToExchangeWallet(walletRow({ id: 2, address: `0x${'f'.repeat(40)}` }));
    const both = new Map(wallets);
    both.set(other.address, other);
    const flows = classifyTxFlows(
      tx({ from: EXCHANGE, to: other.address, value: `0x${XDC(60_000).toString(16)}` }),
      both,
      DEFAULT_THRESHOLD
    );
    expect(flows).toEqual([
      { flowType: 'exchange_outflow', exchangeWalletId: 1 },
      { flowType: 'exchange_inflow', exchangeWalletId: 2 },
    ]);
  });
});

describe('dormancyVerdict', () => {
  const base = rowToDormancyWatch(dormancyRow());
  const NOW = Date.parse('2026-07-27T00:00:00Z');

  it('baselines the first observed activity', () => {
    expect(dormancyVerdict(base, NOW)).toBe('baseline');
  });

  it('reports active inside the dormancy window', () => {
    const w = { ...base, lastActiveAt: '2026-07-01T00:00:00Z' };
    expect(dormancyVerdict(w, NOW)).toBe('active');
  });

  it('reports a wake after the dormancy window', () => {
    const w = { ...base, lastActiveAt: '2026-01-01T00:00:00Z' };
    expect(dormancyVerdict(w, NOW)).toBe('wake');
  });
});

describe('row mapping', () => {
  it('maps an exchange wallet row', () => {
    const w = rowToExchangeWallet(walletRow({ last_balance_wei: '123', last_checked_block: '55' }));
    expect(w.address).toBe(EXCHANGE);
    expect(w.reserveDropThresholdPct).toBe(25);
    expect(w.lastBalanceWei).toBe('123');
    expect(w.lastCheckedBlock).toBe(55);
  });

  it('maps a dormancy watch row', () => {
    const w = rowToDormancyWatch(dormancyRow({ dormant_after_days: '30' }));
    expect(w.dormantAfterDays).toBe(30);
    expect(w.lastActiveAt).toBeNull();
  });
});

// ─── Poller ──────────────────────────────────────────────────────────────────

describe('pollExchangeFlows', () => {
  it('idles quietly when the migration-200 tables are missing', async () => {
    const ctx = makeCtx([], [], { tip: 100, balance: 0n, blocks: new Map() });
    ctx.queryFn.mockRejectedValueOnce(new Error('relation "skynet.exchange_wallets" does not exist'));
    const summary = await pollExchangeFlows(deps(ctx));
    expect(summary.tableMissing).toBe(true);
    expect(summary.activeWallets).toBe(0);
  });

  it('does nothing when no watches are configured', async () => {
    const ctx = makeCtx([], [], { tip: 100, balance: 0n, blocks: new Map() });
    const summary = await pollExchangeFlows(deps(ctx));
    expect(summary.activeWallets).toBe(0);
    expect(ctx.fetchImpl).not.toHaveBeenCalled();
  });

  it('baselines the scan cursor on the first cycle and snapshots the reserve', async () => {
    const ctx = makeCtx([walletRow()], [], { tip: 100, balance: XDC(1_000_000), blocks: new Map() });
    const summary = await pollExchangeFlows(deps(ctx));
    expect(summary.tableMissing).toBe(false);
    expect(summary.blocksScanned).toBe(0); // baseline: no historical catch-up
    expect(ctx.cursor.value).toBe(100);
    expect(summary.snapshotsTaken).toBe(1);
    expect(ctx.snapshots[0]?.[2]).toBe(XDC(1_000_000).toString(10));
    expect(ctx.fireReserveFn).not.toHaveBeenCalled(); // first balance = baseline
  });

  it('records whale flows and fires alerts for new events only', async () => {
    const chain: ChainState = {
      tip: 103,
      balance: XDC(1_000_000),
      blocks: new Map([
        [101, [tx({ to: EXCHANGE, value: `0x${XDC(60_000).toString(16)}` })]],
        [102, [tx({ hash: TX2 })]],
        [103, [tx({ hash: `0x${'3'.repeat(64)}`, value: `0x${XDC(10).toString(16)}` })]],
      ]),
    };
    const ctx = makeCtx([walletRow()], [], chain);
    ctx.cursor.value = 100; // pretend the first cycle already baselined
    const summary = await pollExchangeFlows(deps(ctx));

    expect(summary.blocksScanned).toBe(3);
    // inflow (60k ≥ wallet 50k) + whale_transfer (200k ≥ default 100k); the
    // 10 XDC transfer is ignored.
    expect(summary.whaleFlows).toBe(2);
    expect(ctx.fireWhaleFn).toHaveBeenCalledTimes(2);
    expect(ctx.fireWhaleFn.mock.calls[0]?.[0]).toMatchObject({
      flowType: 'exchange_inflow',
      exchangeLabel: 'example-ex — Hot wallet 1',
    });
    expect(ctx.fireWhaleFn.mock.calls[1]?.[0]).toMatchObject({
      flowType: 'whale_transfer',
      exchangeLabel: null,
    });
    expect(ctx.cursor.value).toBe(103);

    // A re-scan of the same blocks dedupes on (chain, tx, flow_type).
    ctx.cursor.value = 100;
    const again = await pollExchangeFlows(deps(ctx));
    expect(again.whaleFlows).toBe(0);
    expect(ctx.fireWhaleFn).toHaveBeenCalledTimes(2);
  });

  it('bounds the catch-up scan to MAX_BLOCKS_PER_SCAN', async () => {
    const ctx = makeCtx([walletRow()], [], {
      tip: 10_000,
      balance: XDC(1_000_000),
      blocks: new Map(),
    });
    ctx.cursor.value = 1;
    const summary = await pollExchangeFlows(deps(ctx));
    expect(summary.blocksScanned).toBe(MAX_BLOCKS_PER_SCAN);
    expect(ctx.cursor.value).toBe(10_000);
  });

  it('fires a reserve alert when the balance drops past the threshold', async () => {
    const ctx = makeCtx(
      [walletRow({ last_balance_wei: XDC(1_000_000).toString(10) })],
      [],
      { tip: 100, balance: XDC(700_000), blocks: new Map() } // −30% ≥ 25%
    );
    const summary = await pollExchangeFlows(deps(ctx));
    expect(summary.reserveAlerts).toBe(1);
    expect(ctx.fireReserveFn).toHaveBeenCalledTimes(1);
    expect(ctx.fireReserveFn.mock.calls[0]?.[0]).toMatchObject({
      dropPct: 30,
      thresholdPct: 25,
      exchange: 'example-ex',
    });
  });

  it('does not alert on a drop below the threshold or when disabled', async () => {
    const small = makeCtx(
      [walletRow({ last_balance_wei: XDC(1_000_000).toString(10) })],
      [],
      { tip: 100, balance: XDC(900_000), blocks: new Map() } // −10% < 25%
    );
    const s1 = await pollExchangeFlows(deps(small));
    expect(s1.reserveAlerts).toBe(0);

    const disabled = makeCtx(
      [walletRow({ reserve_drop_threshold_pct: '0', last_balance_wei: XDC(1_000_000).toString(10) })],
      [],
      { tip: 100, balance: 0n, blocks: new Map() }
    );
    const s2 = await pollExchangeFlows(deps(disabled));
    expect(s2.reserveAlerts).toBe(0);
    expect(disabled.fireReserveFn).not.toHaveBeenCalled();
  });

  it('baselines dormancy on first activity, then alerts on a wake after the gap', async () => {
    const NOW = Date.parse('2026-07-27T00:00:00Z');
    const sendTx = () => tx({ from: DORMANT, to: WHALE_A, value: `0x${XDC(5).toString(16)}` });

    // First observation: baseline only, no alert.
    const first = makeCtx([], [dormancyRow()], {
      tip: 101,
      balance: 0n,
      blocks: new Map([[101, [sendTx()]]]),
    });
    first.cursor.value = 100;
    const s1 = await pollExchangeFlows(deps(first, { nowMs: NOW }));
    expect(s1.dormancyWakes).toBe(0);
    expect(first.fireDormancyFn).not.toHaveBeenCalled();
    expect(first.dormancyUpdates.length).toBe(1);

    // Later observation after a 100-day gap: wake alert.
    const second = makeCtx(
      [],
      [dormancyRow({ last_active_at: '2026-01-01T00:00:00Z', last_active_block: 50 })],
      { tip: 101, balance: 0n, blocks: new Map([[101, [sendTx()]]]) }
    );
    second.cursor.value = 100;
    const s2 = await pollExchangeFlows(deps(second, { nowMs: NOW }));
    expect(s2.dormancyWakes).toBe(1);
    expect(second.fireDormancyFn).toHaveBeenCalledTimes(1);
    expect(second.fireDormancyFn.mock.calls[0]?.[0]).toMatchObject({
      address: DORMANT,
      dormantAfterDays: 90,
      txHash: TX1,
    });
  });

  it('ignores dormancy sends below min_amount_wei', async () => {
    const ctx = makeCtx(
      [],
      [dormancyRow({ min_amount_wei: XDC(100).toString(10) })],
      {
        tip: 101,
        balance: 0n,
        blocks: new Map([[101, [tx({ from: DORMANT, value: `0x${XDC(5).toString(16)}` })]]]),
      }
    );
    ctx.cursor.value = 100;
    const summary = await pollExchangeFlows(deps(ctx));
    expect(summary.dormancyWakes).toBe(0);
    expect(ctx.dormancyUpdates.length).toBe(0);
  });

  it('marks wallets errored when the RPC is down and never throws', async () => {
    const ctx = makeCtx([walletRow()], [], {
      tip: 100,
      balance: 0n,
      blocks: new Map(),
      rpcDown: true,
    });
    const summary = await pollExchangeFlows(deps(ctx));
    expect(summary.errored).toBe(1);
    expect(summary.snapshotsTaken).toBe(0);
    const errorUpdate = ctx.walletUpdates.find((p) => typeof p[1] === 'string' && p[1].includes('eth_blockNumber'));
    expect(errorUpdate).toBeDefined();
  });

  it('marks wallets errored for unsupported chains', async () => {
    const ctx = makeCtx([walletRow({ chain_id: 51 })], [], {
      tip: 100,
      balance: 0n,
      blocks: new Map(),
    });
    const summary = await pollExchangeFlows(deps(ctx));
    expect(summary.errored).toBe(1);
  });

  it('clears the errored state on the first successful poll', async () => {
    const ctx = makeCtx(
      [walletRow({ last_error: 'timeout', consecutive_failures: 3 })],
      [],
      { tip: 100, balance: XDC(1_000_000), blocks: new Map() }
    );
    const summary = await pollExchangeFlows(deps(ctx));
    expect(summary.errored).toBe(0);
    // The final UPDATE writes balance + tip and clears last_error (SQL side).
    const successUpdate = ctx.walletUpdates.find((p) => p[1] === XDC(1_000_000).toString(10));
    expect(successUpdate).toBeDefined();
  });
});

describe('type exports', () => {
  it('exposes the watch types for the API routes', () => {
    const w: DormancyWatch = rowToDormancyWatch(dormancyRow());
    expect(w.isActive).toBe(true);
  });
});
