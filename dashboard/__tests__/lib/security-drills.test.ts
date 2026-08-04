import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  encodeDrillCalldata,
  decodeRevertReason,
  resolveRehearsalRpc,
  rehearsalTargetError,
  runSecurityDrill,
  rowToDrill,
  SECURITY_DRILL_COLUMNS,
  type SecurityDrill,
} from '@/lib/security-drills';

const TARGET = `0x${'a'.repeat(40)}`;
const ACTOR = `0x${'b'.repeat(40)}`;
const VICTIM = `0x${'c'.repeat(40)}`;
const ROLE = `0x${'00'.repeat(32)}`;
const FORK_RPC = 'http://127.0.0.1:8545';
const APOTHEM_RPC = 'https://apothem.example rpc'.replace(' ', '');
const MAINNET_RPC = 'https://rpc.xdc.example';

const word = (hex: string) => hex.replace(/^0x/i, '').padStart(64, '0');

// ─── Calldata encoding ───────────────────────────────────────────────────────

describe('encodeDrillCalldata (#742)', () => {
  it('encodes parameterless actions as the bare selector', () => {
    expect(encodeDrillCalldata('pause')).toBe('0x8456cb59');
    expect(encodeDrillCalldata('unpause')).toBe('0x3f4ba83a');
  });

  it('encodes blacklist/unblacklist with the address word', () => {
    expect(encodeDrillCalldata('blacklist', { address: VICTIM })).toBe(
      `0xf9f92be4${word(VICTIM)}`
    );
    expect(encodeDrillCalldata('unblacklist', { address: VICTIM })).toBe(
      `0x75e3661e${word(VICTIM)}`
    );
  });

  it('encodes role actions as selector + role word + address word', () => {
    expect(encodeDrillCalldata('grant_role', { role: ROLE, address: VICTIM })).toBe(
      `0x2f2ff15d${word(ROLE)}${word(VICTIM)}`
    );
    expect(encodeDrillCalldata('revoke_role', { role: ROLE, address: VICTIM })).toBe(
      `0xd547741f${word(ROLE)}${word(VICTIM)}`
    );
  });

  it('rejects missing or malformed params', () => {
    expect(() => encodeDrillCalldata('blacklist')).toThrow(/param_address/);
    expect(() => encodeDrillCalldata('blacklist', { address: '0x1234' })).toThrow(/param_address/);
    expect(() => encodeDrillCalldata('grant_role', { address: VICTIM })).toThrow(/param_role/);
    expect(() => encodeDrillCalldata('grant_role', { role: '0xabcd', address: VICTIM })).toThrow(
      /param_role/
    );
    // @ts-expect-error unknown action must throw
    expect(() => encodeDrillCalldata('selfdestruct')).toThrow(/unknown action/);
  });
});

// ─── Revert reason decoding ─────────────────────────────────────────────────

function encodeErrorString(reason: string): string {
  const bytes = new TextEncoder().encode(reason);
  const dataHex = Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
  const padded = dataHex.padEnd(Math.ceil(bytes.length / 32) * 64, '0');
  return `0x08c379a0${word('20')}${word(bytes.length.toString(16))}${padded}`;
}

describe('decodeRevertReason (#742)', () => {
  it('decodes a standard Error(string) payload', () => {
    expect(decodeRevertReason(encodeErrorString('Pausable: already paused'))).toBe(
      'Pausable: already paused'
    );
  });

  it('returns null for custom errors, malformed input and non-strings', () => {
    expect(decodeRevertReason('0x12345678')).toBeNull(); // custom error selector
    expect(decodeRevertReason('0x')).toBeNull();
    expect(decodeRevertReason('not-hex')).toBeNull();
    expect(decodeRevertReason(null)).toBeNull();
    expect(decodeRevertReason(undefined)).toBeNull();
    // truncated payload
    expect(decodeRevertReason(`0x08c379a0${word('20')}`)).toBeNull();
  });
});

// ─── Rehearsal endpoint resolution + mainnet guard ───────────────────────────

describe('resolveRehearsalRpc (#742)', () => {
  const urlForChain = (chainId: number) =>
    chainId === 50 ? MAINNET_RPC : chainId === 51 ? APOTHEM_RPC : null;

  it('uses the explicit fork RPC when set', () => {
    const res = resolveRehearsalRpc(
      { chainId: 50, rehearsalRpcUrl: FORK_RPC },
      { rpcUrlForChain: urlForChain }
    );
    expect(res).toEqual({ ok: true, url: FORK_RPC });
  });

  it('falls back to Apothem when no fork URL is set', () => {
    const res = resolveRehearsalRpc(
      { chainId: 50, rehearsalRpcUrl: null },
      { rpcUrlForChain: urlForChain }
    );
    expect(res).toEqual({ ok: true, url: APOTHEM_RPC });
  });

  it('refuses a fork URL that equals the main RPC (case/trailing-slash insensitive)', () => {
    for (const url of [MAINNET_RPC, MAINNET_RPC.toUpperCase(), `${MAINNET_RPC}/`]) {
      const res = resolveRehearsalRpc(
        { chainId: 50, rehearsalRpcUrl: url },
        { rpcUrlForChain: urlForChain }
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toMatch(/never the live chain/);
    }
  });

  it('refuses when Apothem resolution collapses onto the main RPC', () => {
    const res = resolveRehearsalRpc(
      { chainId: 50, rehearsalRpcUrl: null },
      { rpcUrlForChain: () => MAINNET_RPC }
    );
    expect(res.ok).toBe(false);
  });

  it('errors when no rehearsal RPC is configured at all', () => {
    const res = resolveRehearsalRpc(
      { chainId: 50, rehearsalRpcUrl: null },
      { rpcUrlForChain: () => null }
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/no rehearsal RPC/);
  });

  // ── #965 follow-up: narrow rehearsal-target host guard ──────────────────
  // This is the case that proves the fix did NOT just reach for
  // guardedFetch: the metadata address must be refused while loopback (the
  // feature's actual, documented rehearsal target) is still permitted.

  it('refuses the cloud metadata address as an explicit rehearsal target', () => {
    const res = resolveRehearsalRpc(
      { chainId: 50, rehearsalRpcUrl: 'http://169.254.169.254/latest/meta-data/iam/security-credentials/' },
      { rpcUrlForChain: urlForChain }
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/private\/link-local\/reserved/);
  });

  it('still permits loopback (127.0.0.1) as an explicit rehearsal target', () => {
    const res = resolveRehearsalRpc(
      { chainId: 50, rehearsalRpcUrl: FORK_RPC },
      { rpcUrlForChain: urlForChain }
    );
    expect(res).toEqual({ ok: true, url: FORK_RPC });
  });

  it('refuses the wider link-local range and other private ranges beyond loopback', () => {
    for (const url of [
      'http://169.254.1.1:8545',   // link-local, not just the metadata IP itself
      'http://10.0.0.5:8545',      // RFC1918
      'http://172.16.0.5:8545',    // RFC1918
      'http://192.168.1.5:8545',   // RFC1918
      'http://100.64.0.5:8545',    // CGNAT
    ]) {
      const res = resolveRehearsalRpc({ chainId: 50, rehearsalRpcUrl: url }, { rpcUrlForChain: urlForChain });
      expect(res.ok).toBe(false);
    }
  });

  it('permits localhost and ::1 in addition to 127.0.0.1', () => {
    for (const url of ['http://localhost:8545', 'http://[::1]:8545']) {
      const res = resolveRehearsalRpc({ chainId: 50, rehearsalRpcUrl: url }, { rpcUrlForChain: urlForChain });
      expect(res.ok).toBe(true);
    }
  });

  it('permits an ordinary public host as an explicit fork RPC', () => {
    const res = resolveRehearsalRpc(
      { chainId: 50, rehearsalRpcUrl: 'https://fork.example.com:8545' },
      { rpcUrlForChain: urlForChain }
    );
    expect(res).toEqual({ ok: true, url: 'https://fork.example.com:8545' });
  });
});

describe('rehearsalTargetError (#965 follow-up)', () => {
  it('refuses the metadata address and permits loopback directly', () => {
    expect(rehearsalTargetError('http://169.254.169.254/')).toMatch(/private\/link-local\/reserved/);
    expect(rehearsalTargetError('http://127.0.0.1:8545')).toBeNull();
  });

  it('refuses a non-http(s) protocol', () => {
    expect(rehearsalTargetError('file:///etc/passwd')).toMatch(/unsupported protocol/);
  });

  it('refuses an unparseable URL', () => {
    expect(rehearsalTargetError('not a url')).toMatch(/not a valid URL/);
  });
});

// ─── Drill execution ────────────────────────────────────────────────────────

function drillRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 7,
    name: 'Pause Subnet bridge',
    action: 'pause',
    chain_id: 50,
    target_address: TARGET,
    actor_address: ACTOR,
    param_address: null,
    param_role: null,
    rehearsal_rpc_url: FORK_RPC,
    notes: null,
    status: 'pending',
    revert_reason: null,
    gas_estimate: null,
    block_number: null,
    executed_at: null,
    executed_by: null,
    last_error: null,
    run_count: 0,
    created_at: '2026-07-26T00:00:00Z',
    updated_at: '2026-07-26T00:00:00Z',
    ...overrides,
  };
}

interface MockCtx {
  queryFn: any;
  fetchImpl: any;
  rpcCalls: Array<{ method: string; params: unknown[] }>;
  updates: Array<{ sql: string; params: unknown[] }>;
}

function makeCtx(
  rows: unknown[],
  rpcHandler: (method: string, params: any[]) => { status?: number; body?: unknown }
): MockCtx {
  const updates: MockCtx['updates'] = [];
  const rpcCalls: MockCtx['rpcCalls'] = [];
  const queryFn = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.startsWith('SELECT')) return { rows };
    updates.push({ sql, params });
    return { rows: [] };
  });
  const fetchImpl = vi.fn(async (_url: string, init: any) => {
    const { method, params } = JSON.parse(init.body);
    rpcCalls.push({ method, params });
    const r = rpcHandler(method, params);
    return {
      ok: !r.status || r.status < 400,
      status: r.status ?? 200,
      json: async () => r.body,
    } as any;
  });
  return { queryFn, fetchImpl, rpcCalls, updates };
}

const rpcOk = (result: unknown) => ({ body: { jsonrpc: '2.0', id: 1, result } });

const PASS_RPC = (method: string) => {
  switch (method) {
    case 'eth_blockNumber':
      return rpcOk('0x2000');
    case 'eth_call':
      return rpcOk('0x');
    case 'eth_estimateGas':
      return rpcOk('0xcb5e'); // 52062
    default:
      return rpcOk(null);
  }
};

describe('runSecurityDrill (#742)', () => {
  it('returns a not-found error for an unknown drill id', async () => {
    const ctx = makeCtx([], PASS_RPC);
    const res = await runSecurityDrill(999, 'ops', { queryFn: ctx.queryFn, fetchImpl: ctx.fetchImpl });
    expect(res).toEqual({ ok: false, error: 'Drill not found' });
    expect(ctx.updates).toHaveLength(0);
  });

  it('simulates from the actor address and records passed + gas + block', async () => {
    const ctx = makeCtx([drillRow()], PASS_RPC);
    const res = await runSecurityDrill(7, 'alice', { queryFn: ctx.queryFn, fetchImpl: ctx.fetchImpl });

    expect(res.ok).toBe(true);
    expect(res.status).toBe('passed');
    expect(res.gasEstimate).toBe(52062);
    expect(res.blockNumber).toBe(8192);

    const ethCall = ctx.rpcCalls.find((c) => c.method === 'eth_call');
    expect(ethCall).toBeDefined();
    expect(ethCall!.params![0]).toEqual({ from: ACTOR, to: TARGET, data: '0x8456cb59' });

    expect(ctx.updates).toHaveLength(1);
    const u = ctx.updates[0]!;
    expect(u.sql).toMatch(/UPDATE skynet\.security_response_drills/);
    expect(u.params).toEqual([7, 'passed', null, 52062, 8192, null, 'alice']);
  });

  it('records a revert with the decoded Error(string) reason', async () => {
    const revert = encodeErrorString('AccessControl: missing role');
    const ctx = makeCtx([drillRow()], (method) =>
      method === 'eth_call'
        ? { body: { jsonrpc: '2.0', id: 1, error: { code: 3, message: 'execution reverted', data: revert } } }
        : PASS_RPC(method)
    );
    const res = await runSecurityDrill(7, 'bob', { queryFn: ctx.queryFn, fetchImpl: ctx.fetchImpl });

    expect(res.ok).toBe(false);
    expect(res.status).toBe('reverted');
    expect(res.revertReason).toBe('AccessControl: missing role');
    expect(ctx.updates[0]!.params[1]).toBe('reverted');
    expect(ctx.updates[0]!.params[2]).toBe('AccessControl: missing role');
    // No gas estimation after a revert.
    expect(ctx.rpcCalls.some((c) => c.method === 'eth_estimateGas')).toBe(false);
  });

  it('falls back to the RPC error message for custom (non-Error(string)) reverts', async () => {
    const ctx = makeCtx([drillRow()], (method) =>
      method === 'eth_call'
        ? { body: { jsonrpc: '2.0', id: 1, error: { code: 3, message: 'execution reverted', data: '0x12345678' } } }
        : PASS_RPC(method)
    );
    const res = await runSecurityDrill(7, 'bob', { queryFn: ctx.queryFn, fetchImpl: ctx.fetchImpl });
    expect(res.status).toBe('reverted');
    expect(res.revertReason).toBe('execution reverted');
  });

  it('marks the drill failed when the rehearsal RPC is unreachable', async () => {
    const ctx = makeCtx([drillRow()], () => ({ status: 502 }));
    const res = await runSecurityDrill(7, 'ops', { queryFn: ctx.queryFn, fetchImpl: ctx.fetchImpl });
    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
    expect(ctx.updates[0]!.params[1]).toBe('failed');
    expect(String(ctx.updates[0]!.params[5])).toMatch(/eth_call failed/);
  });

  it('refuses to rehearse (no RPC call at all) when rehearsal_rpc_url targets the cloud metadata address', async () => {
    const ctx = makeCtx(
      [drillRow({ rehearsal_rpc_url: 'http://169.254.169.254/latest/meta-data/iam/security-credentials/' })],
      PASS_RPC
    );
    const res = await runSecurityDrill(7, 'ops', { queryFn: ctx.queryFn, fetchImpl: ctx.fetchImpl });
    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
    expect(String(ctx.updates[0]!.params[5])).toMatch(/private\/link-local\/reserved/);
    expect(ctx.rpcCalls).toHaveLength(0);
  });

  it('still runs a drill whose rehearsal_rpc_url is loopback (the legitimate local-fork case)', async () => {
    const ctx = makeCtx([drillRow({ rehearsal_rpc_url: FORK_RPC })], PASS_RPC);
    const res = await runSecurityDrill(7, 'ops', { queryFn: ctx.queryFn, fetchImpl: ctx.fetchImpl });
    expect(res.ok).toBe(true);
    expect(res.status).toBe('passed');
    expect(ctx.rpcCalls.length).toBeGreaterThan(0);
  });

  it('refuses to rehearse when the fork URL is the main RPC', async () => {
    const ctx = makeCtx([drillRow({ rehearsal_rpc_url: MAINNET_RPC })], PASS_RPC);
    const res = await runSecurityDrill(7, 'ops', {
      queryFn: ctx.queryFn,
      fetchImpl: ctx.fetchImpl,
      rpcUrlForChain: (id) => (id === 50 ? MAINNET_RPC : APOTHEM_RPC),
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
    expect(String(ctx.updates[0]!.params[5])).toMatch(/never the live chain/);
    // Not a single RPC call went out.
    expect(ctx.rpcCalls).toHaveLength(0);
  });

  it('marks an invalid stored definition failed without touching the RPC', async () => {
    const ctx = makeCtx([drillRow({ action: 'blacklist', param_address: null })], PASS_RPC);
    const res = await runSecurityDrill(7, 'ops', { queryFn: ctx.queryFn, fetchImpl: ctx.fetchImpl });
    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
    expect(String(ctx.updates[0]!.params[5])).toMatch(/invalid drill definition/);
    expect(ctx.rpcCalls).toHaveLength(0);
  });

  it('tolerates a gas-estimation failure and still passes', async () => {
    const ctx = makeCtx([drillRow()], (method) =>
      method === 'eth_estimateGas'
        ? { body: { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'gas required exceeds allowance' } } }
        : PASS_RPC(method)
    );
    const res = await runSecurityDrill(7, 'ops', { queryFn: ctx.queryFn, fetchImpl: ctx.fetchImpl });
    expect(res.ok).toBe(true);
    expect(res.status).toBe('passed');
    expect(res.gasEstimate).toBeNull();
  });

  it('maps a missing table to a migration hint', async () => {
    const queryFn = vi.fn(async () => {
      throw new Error('relation "skynet.security_response_drills" does not exist');
    });
    const res = await runSecurityDrill(7, 'ops', { queryFn });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/Migration 177/);
  });
});

// ─── Row mapping ─────────────────────────────────────────────────────────────

describe('rowToDrill (#742)', () => {
  it('maps snake_case columns and normalizes addresses', () => {
    const d: SecurityDrill = rowToDrill(
      drillRow({
        target_address: TARGET.toUpperCase().replace('0X', '0x'),
        status: 'passed',
        gas_estimate: '52062',
        run_count: '3',
      })
    );
    expect(d.targetAddress).toBe(TARGET);
    expect(d.status).toBe('passed');
    expect(d.gasEstimate).toBe(52062);
    expect(d.runCount).toBe(3);
  });

  it('column list stays in sync with the drill fields', () => {
    for (const col of [
      'name', 'action', 'chain_id', 'target_address', 'actor_address',
      'param_address', 'param_role', 'rehearsal_rpc_url', 'status',
      'revert_reason', 'gas_estimate', 'block_number', 'executed_at',
      'executed_by', 'last_error', 'run_count',
    ]) {
      expect(SECURITY_DRILL_COLUMNS).toContain(col);
    }
  });
});
