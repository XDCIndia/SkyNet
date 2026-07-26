import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  pollTreasuryWallets,
  rowToWallet,
  diffSafeConfig,
  fetchSafeConfig,
  decodeAddressArray,
  decodeAddressWord,
  decodeUint256Word,
  functionSelector,
  SAFE_GET_OWNERS_SELECTOR,
  SAFE_GET_THRESHOLD_SELECTOR,
  SAFE_GET_MODULES_PAGINATED_SELECTOR,
  SAFE_GET_GUARD_SELECTOR,
  type TreasuryWallet,
} from '@/lib/treasury-watch';

const TIP = 8192;

const A = `0x${'a'.repeat(40)}`;
const B = `0x${'b'.repeat(40)}`;
const C = `0x${'c'.repeat(40)}`;
const D = `0x${'d'.repeat(40)}`;
const WALLET = `0x${'f'.repeat(40)}`;
const ZERO = '0x0000000000000000000000000000000000000000';
const SENTINEL = '0x0000000000000000000000000000000000000001';

// ─── ABI encoding helpers (test-side mirror of the wire format) ──────────────

const word = (hex: string) => hex.replace(/^0x/i, '').padStart(64, '0');
const encodeUint = (n: number | bigint) => `0x${word(n.toString(16))}`;
const encodeAddr = (a: string) => `0x${word(a)}`;
const encodeOwners = (owners: string[]) =>
  `0x${word('20')}${word(owners.length.toString(16))}${owners.map(word).join('')}`;
// getModulesPaginated returns (address[] modules, address next): head =
// [array offset, next address], array data at the offset.
const encodeModules = (modules: string[]) =>
  `0x${word('40')}${word(SENTINEL)}${word(modules.length.toString(16))}${modules.map(word).join('')}`;

const XDC = (n: number) => BigInt(n) * 10n ** 18n;

// ─── Fixtures ────────────────────────────────────────────────────────────────

function walletRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    address: WALLET,
    label: 'XDC Foundation Ops',
    chain_id: 50,
    wallet_type: 'safe',
    outflow_threshold_wei: '0',
    severity: 'critical',
    is_active: true,
    last_balance_wei: null,
    last_balance_at: null,
    owners: null,
    threshold: null,
    modules: null,
    guard: null,
    last_config_change_at: null,
    last_checked_block: null,
    last_error: null,
    consecutive_failures: 0,
    created_at: '2026-07-26T00:00:00Z',
    updated_at: '2026-07-26T00:00:00Z',
    ...overrides,
  };
}

interface RpcState {
  balance: bigint;
  owners: string[];
  threshold: number;
  modules?: string[];
  guard?: string;
  /** block number → eth_getBlockByNumber result body */
  blocks?: Map<number, unknown>;
}

const rpcOk = (result: unknown) => ({ body: { jsonrpc: '2.0', id: 1, result } });

function defaultRpc(state: RpcState): (method: string, params: any[]) => { status?: number; body?: unknown } {
  return (method: string, params: any[]) => {
    switch (method) {
      case 'eth_blockNumber':
        return rpcOk(`0x${TIP.toString(16)}`);
      case 'eth_getBalance':
        return rpcOk(`0x${state.balance.toString(16)}`);
      case 'eth_call': {
        const data = String(params[0]?.data ?? '');
        if (data.startsWith('0xa0e67e2b')) return rpcOk(encodeOwners(state.owners));
        if (data.startsWith('0xe75235b8')) return rpcOk(encodeUint(state.threshold));
        if (data.startsWith('0xcc2f8452')) return rpcOk(encodeModules(state.modules ?? []));
        if (data.startsWith('0xc9106389')) return rpcOk(encodeAddr(state.guard ?? ZERO));
        return rpcOk('0x');
      }
      case 'eth_getBlockByNumber': {
        const n = Number.parseInt(String(params[0]), 16);
        return rpcOk(state.blocks?.get(n) ?? { transactions: [] });
      }
      default:
        return rpcOk(null);
    }
  };
}

interface MockCtx {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  queryFn: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fetchImpl: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fireDriftFn: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fireOutflowFn: any;
  updates: Array<{ sql: string; params: unknown[] }>;
}

function makeCtx(
  rows: any[],
  rpcHandler: (method: string, params: any[]) => { status?: number; body?: unknown }
): MockCtx {
  const updates: Array<{ sql: string; params: unknown[] }> = [];
  const queryFn = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('SELECT') && sql.includes('FROM skynet.treasury_wallets')) {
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
  const fireDriftFn = vi.fn(async () => 42);
  const fireOutflowFn = vi.fn(async () => 43);
  return { queryFn, fetchImpl, fireDriftFn, fireOutflowFn, updates };
}

const urlForChain = (chainId: number) =>
  chainId === 50 ? 'https://rpc.example.com' : chainId === 51 ? 'https://apothem.example.com' : null;

function deps(ctx: MockCtx) {
  return {
    queryFn: ctx.queryFn,
    fetchImpl: ctx.fetchImpl,
    fireDriftFn: ctx.fireDriftFn,
    fireOutflowFn: ctx.fireOutflowFn,
    rpcUrlForChain: urlForChain,
  };
}

// ─── Safe ABI selectors ──────────────────────────────────────────────────────

describe('Safe ABI selectors', () => {
  it('derives the well-known 4-byte selectors from keccak256', () => {
    expect(SAFE_GET_OWNERS_SELECTOR).toBe('0xa0e67e2b');
    expect(SAFE_GET_THRESHOLD_SELECTOR).toBe('0xe75235b8');
    expect(SAFE_GET_MODULES_PAGINATED_SELECTOR).toBe('0xcc2f8452');
    expect(SAFE_GET_GUARD_SELECTOR).toBe('0xc9106389');
  });

  it('functionSelector matches the registry constants', () => {
    expect(functionSelector('getOwners()')).toBe(SAFE_GET_OWNERS_SELECTOR);
    expect(functionSelector('getThreshold()')).toBe(SAFE_GET_THRESHOLD_SELECTOR);
  });
});

// ─── ABI decoding ────────────────────────────────────────────────────────────

describe('ABI decoders', () => {
  it('decodes a uint256 word', () => {
    expect(decodeUint256Word(encodeUint(2))).toBe(2);
    expect(decodeUint256Word('0x')).toBeNull();
    expect(decodeUint256Word('garbage')).toBeNull();
  });

  it('decodes an address word', () => {
    expect(decodeAddressWord(encodeAddr(A))).toBe(A);
    expect(decodeAddressWord('0x1234')).toBeNull();
  });

  it('decodes getOwners() address[] payloads', () => {
    expect(decodeAddressArray(encodeOwners([A, B]), 0)).toEqual([A, B]);
    expect(decodeAddressArray(encodeOwners([]), 0)).toEqual([]);
  });

  it('decodes getModulesPaginated() (address[], address) payloads', () => {
    expect(decodeAddressArray(encodeModules([C]), 0)).toEqual([C]);
  });

  it('rejects truncated payloads instead of reading out of bounds', () => {
    // Declares 2 owners but carries only 1.
    const truncated = `0x${word('20')}${word('2')}${word(A)}`;
    expect(decodeAddressArray(truncated, 0)).toBeNull();
  });
});

// ─── fetchSafeConfig ─────────────────────────────────────────────────────────

describe('fetchSafeConfig', () => {
  const fetchFor = (state: RpcState) => {
    const handler = defaultRpc(state);
    return vi.fn(async (_url: any, init: any) => {
      const { method, params } = JSON.parse(init.body);
      const { status = 200, body } = handler(method, params);
      return new Response(JSON.stringify(body), { status });
    });
  };

  it('reads owners, threshold, modules and guard', async () => {
    const res = await fetchSafeConfig(
      'https://rpc.example.com',
      WALLET,
      fetchFor({ balance: 0n, owners: [A, B], threshold: 2, modules: [C], guard: D }) as any
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.config.owners).toEqual([A, B]);
      expect(res.config.threshold).toBe(2);
      expect(res.config.modules).toEqual([C]);
      expect(res.config.guard).toBe(D);
    }
  });

  it('marks optional fields unknown when the calls revert (older Safe)', async () => {
    const handler = (method: string, params: any[]) => {
      if (method === 'eth_call') {
        const data = String(params[0]?.data ?? '');
        if (data.startsWith('0xa0e67e2b')) return rpcOk(encodeOwners([A]));
        if (data.startsWith('0xe75235b8')) return rpcOk(encodeUint(1));
        // getModulesPaginated / getGuard revert on old Safes.
        return { body: { jsonrpc: '2.0', id: 1, error: { message: 'execution reverted' } } };
      }
      return rpcOk(null);
    };
    const fetchImpl = vi.fn(async (_url: any, init: any) => {
      const { method, params } = JSON.parse(init.body);
      const { body } = handler(method, params);
      return new Response(JSON.stringify(body), { status: 200 });
    });
    const res = await fetchSafeConfig('https://rpc.example.com', WALLET, fetchImpl as any);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.config.owners).toEqual([A]);
      expect(res.config.threshold).toBe(1);
      expect(res.config.modules).toBeNull();
      expect(res.config.guard).toBeNull();
    }
  });

  it('fails the read when getOwners reverts (not a Safe / RPC down)', async () => {
    const fetchImpl = vi.fn(async () => new Response('Bad Gateway', { status: 502 }));
    const res = await fetchSafeConfig('https://rpc.example.com', WALLET, fetchImpl as any);
    expect(res.ok).toBe(false);
  });
});

// ─── diffSafeConfig ──────────────────────────────────────────────────────────

describe('diffSafeConfig', () => {
  const base = { owners: [A, B], threshold: 2, modules: [] as string[], guard: ZERO };

  it('reports owner additions and removals', () => {
    const changes = diffSafeConfig(base, { ...base, owners: [A, C] });
    expect(changes).toHaveLength(1);
    expect(changes[0]).toContain('owners changed (2 → 2');
    expect(changes[0]).toContain(`removed: ${B}`);
    expect(changes[0]).toContain(`added: ${C}`);
  });

  it('reports threshold changes', () => {
    const changes = diffSafeConfig(base, { ...base, threshold: 1 });
    expect(changes).toEqual(['threshold changed (2 → 1)']);
  });

  it('reports module changes', () => {
    const changes = diffSafeConfig(base, { ...base, modules: [C] });
    expect(changes).toHaveLength(1);
    expect(changes[0]).toContain('modules changed (0 → 1');
    expect(changes[0]).toContain(`added: ${C}`);
  });

  it('reports guard changes with human-readable none', () => {
    const changes = diffSafeConfig(base, { ...base, guard: D });
    expect(changes).toEqual([`guard changed (none → ${D})`]);
  });

  it('ignores owner-set order and case', () => {
    const changes = diffSafeConfig(base, {
      ...base,
      owners: [B.toUpperCase().replace('0X', '0x'), A],
    });
    expect(changes).toEqual([]);
  });

  it('skips fields that are unknown (null) on either side', () => {
    expect(diffSafeConfig({ ...base, modules: null }, { ...base, modules: [C] })).toEqual([]);
    expect(diffSafeConfig({ ...base, guard: null }, { ...base, guard: D })).toEqual([]);
    expect(diffSafeConfig({ ...base, owners: null }, { ...base, owners: [C] })).toEqual([]);
  });
});

// ─── pollTreasuryWallets ─────────────────────────────────────────────────────

describe('pollTreasuryWallets', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('stores a baseline on the first poll without firing alerts', async () => {
    const ctx = makeCtx(
      [walletRow()],
      defaultRpc({ balance: XDC(1000), owners: [A, B], threshold: 2 })
    );
    const summary = await pollTreasuryWallets(deps(ctx));

    expect(summary.activeWallets).toBe(1);
    expect(summary.balancesUpdated).toBe(1);
    expect(summary.configDrifts).toBe(0);
    expect(summary.outflows).toBe(0);
    expect(ctx.fireDriftFn).not.toHaveBeenCalled();
    expect(ctx.fireOutflowFn).not.toHaveBeenCalled();

    const update = ctx.updates.find((u) => u.sql.includes('last_balance_wei = $2'));
    expect(update).toBeDefined();
    expect(update!.params[1]).toBe(XDC(1000).toString(10));
    expect(JSON.parse(String(update!.params[2]))).toEqual([A, B]);
    expect(update!.params[3]).toBe(2);
  });

  it('fires a config-drift alert when the owner set changes', async () => {
    const ctx = makeCtx(
      [walletRow({
        owners: [A, B],
        threshold: 2,
        modules: [],
        guard: ZERO,
        last_balance_wei: XDC(1000).toString(10),
        last_checked_block: TIP - 10,
      })],
      defaultRpc({ balance: XDC(1000), owners: [A, C], threshold: 2 })
    );
    const summary = await pollTreasuryWallets(deps(ctx));

    expect(summary.configDrifts).toBe(1);
    expect(summary.alertsFired).toBe(1);
    expect(ctx.fireDriftFn).toHaveBeenCalledTimes(1);
    const input = ctx.fireDriftFn.mock.calls[0][0];
    expect(input.label).toBe('XDC Foundation Ops');
    expect(input.changes.join(' ')).toContain('owners changed');
    expect(input.blockNumber).toBe(TIP);
  });

  it('fires a config-drift alert when the threshold drops', async () => {
    const ctx = makeCtx(
      [walletRow({
        owners: [A, B],
        threshold: 2,
        modules: [],
        guard: ZERO,
        last_balance_wei: XDC(1000).toString(10),
        last_checked_block: TIP - 10,
      })],
      defaultRpc({ balance: XDC(1000), owners: [A, B], threshold: 1 })
    );
    await pollTreasuryWallets(deps(ctx));

    const input = ctx.fireDriftFn.mock.calls[0][0];
    expect(input.changes).toEqual(['threshold changed (2 → 1)']);
  });

  it('fires an outflow alert with amount, destination and wallet label', async () => {
    const blocks = new Map<number, unknown>([
      [
        TIP - 5,
        {
          transactions: [
            { from: WALLET, to: D, value: `0x${XDC(500).toString(16)}` },
          ],
        },
      ],
    ]);
    const ctx = makeCtx(
      [walletRow({
        owners: [A, B],
        threshold: 2,
        modules: [],
        guard: ZERO,
        last_balance_wei: XDC(1000).toString(10),
        outflow_threshold_wei: XDC(100).toString(10),
        last_checked_block: TIP - 10,
      })],
      defaultRpc({ balance: XDC(500), owners: [A, B], threshold: 2, blocks })
    );
    const summary = await pollTreasuryWallets(deps(ctx));

    expect(summary.outflows).toBe(1);
    expect(ctx.fireOutflowFn).toHaveBeenCalledTimes(1);
    const input = ctx.fireOutflowFn.mock.calls[0][0];
    expect(input.amountWei).toBe(XDC(500).toString(10));
    expect(input.destination).toBe(D);
    expect(input.label).toBe('XDC Foundation Ops');
    expect(input.previousBalanceWei).toBe(XDC(1000).toString(10));
    expect(input.newBalanceWei).toBe(XDC(500).toString(10));
  });

  it('reports destination unknown for Safe-internal outflows', async () => {
    const ctx = makeCtx(
      [walletRow({
        owners: [A, B],
        threshold: 2,
        modules: [],
        guard: ZERO,
        last_balance_wei: XDC(1000).toString(10),
        outflow_threshold_wei: XDC(100).toString(10),
        last_checked_block: TIP - 10,
      })],
      // Balance dropped 500 XDC but no direct transfer is visible on-chain.
      defaultRpc({ balance: XDC(500), owners: [A, B], threshold: 2 })
    );
    await pollTreasuryWallets(deps(ctx));

    const input = ctx.fireOutflowFn.mock.calls[0][0];
    expect(input.destination).toBe('unknown');
  });

  it('does not alert on drops below the configured threshold', async () => {
    const ctx = makeCtx(
      [walletRow({
        last_balance_wei: XDC(1000).toString(10),
        outflow_threshold_wei: XDC(100).toString(10),
        last_checked_block: TIP - 10,
      })],
      defaultRpc({ balance: XDC(950), owners: [A, B], threshold: 2 })
    );
    const summary = await pollTreasuryWallets(deps(ctx));

    expect(summary.outflows).toBe(0);
    expect(ctx.fireOutflowFn).not.toHaveBeenCalled();
  });

  it('never alerts on outflows when the threshold is 0 (disabled)', async () => {
    const ctx = makeCtx(
      [walletRow({
        last_balance_wei: XDC(1000).toString(10),
        outflow_threshold_wei: '0',
        last_checked_block: TIP - 10,
      })],
      defaultRpc({ balance: 0n, owners: [A, B], threshold: 2 })
    );
    await pollTreasuryWallets(deps(ctx));

    expect(ctx.fireOutflowFn).not.toHaveBeenCalled();
  });

  it('tracks balance only for eoa wallets (no Safe config calls)', async () => {
    const ctx = makeCtx(
      [walletRow({ wallet_type: 'eoa' })],
      defaultRpc({ balance: XDC(42), owners: [], threshold: 0 })
    );
    const summary = await pollTreasuryWallets(deps(ctx));

    expect(summary.balancesUpdated).toBe(1);
    expect(ctx.fireDriftFn).not.toHaveBeenCalled();
    const ethCalls = ctx.fetchImpl.mock.calls.filter((c: any[]) => {
      const { method } = JSON.parse(c[1].body);
      return method === 'eth_call';
    });
    expect(ethCalls).toHaveLength(0);
    // EOA update must not write config columns.
    const update = ctx.updates.find((u) => u.sql.includes('last_balance_wei = $2'));
    expect(update!.sql).not.toContain('owners = ');
  });

  it('marks the wallet errored when the RPC is down and never throws', async () => {
    const ctx = makeCtx(
      [walletRow()],
      () => ({ status: 502, body: 'Bad Gateway' })
    );
    const summary = await pollTreasuryWallets(deps(ctx));

    expect(summary.errored).toBe(1);
    expect(summary.balancesUpdated).toBe(0);
    const errUpdate = ctx.updates.find((u) => u.sql.includes('consecutive_failures = consecutive_failures + 1'));
    expect(errUpdate).toBeDefined();
  });

  it('idles quietly when the treasury_wallets table is missing', async () => {
    const queryFn = vi.fn(async () => {
      throw new Error('relation "skynet.treasury_wallets" does not exist');
    });
    const summary = await pollTreasuryWallets({ queryFn, rpcUrlForChain: urlForChain });

    expect(summary.tableMissing).toBe(true);
    expect(summary.activeWallets).toBe(0);
  });

  it('rowToWallet maps stored state defensively', () => {
    const w: TreasuryWallet = rowToWallet(walletRow({
      owners: [A, B],
      threshold: 2,
      modules: '[]',
      guard: ZERO,
      outflow_threshold_wei: '100000000000000000000',
      last_balance_wei: '5000000000000000000000',
      last_checked_block: 8100,
    }));
    expect(w.address).toBe(WALLET);
    expect(w.owners).toEqual([A, B]);
    expect(w.threshold).toBe(2);
    expect(w.modules).toEqual([]);
    expect(w.guard).toBe(ZERO);
    expect(w.outflowThresholdWei).toBe('100000000000000000000');
    expect(w.lastBalanceWei).toBe('5000000000000000000000');
    expect(w.lastCheckedBlock).toBe(8100);
  });
});
