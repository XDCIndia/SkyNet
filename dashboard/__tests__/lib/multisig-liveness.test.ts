import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  pollMultisigWatches,
  rowToWatch,
  decodeOwnersResult,
  SAFE_EVENTS,
  MAX_BLOCKS_PER_POLL,
  type MultisigWatch,
} from '@/lib/multisig-liveness';

const TIP = 8192;
const CONFIRMED_TIP = TIP - 2; // CONFIRMATIONS = 2

// Well-known Safe (Gnosis) event topic0 values — pinned as known-answer.
const APPROVE_HASH_TOPIC0 =
  '0xf2a0eb156472d1440255b0d7c1e19cc07115d1051fe605b0dce69acfec884d9c';
const EXECUTION_SUCCESS_TOPIC0 =
  '0x442e715f626346e8c54381002da614f62bee8d27386535b2521ec8540898556e';
const EXECUTION_FAILURE_TOPIC0 =
  '0x23428b18acfb3ea64b08dc0c1d296ea9c09702c09083ca5272e64d115b687d23';

const SAFE = '0x' + 'a'.repeat(40);
const OWNER_A = '0x' + '1'.repeat(40);
const OWNER_B = '0x' + '2'.repeat(40);
const TX_HASH = '0x' + 'b'.repeat(64);

function topicForAddress(addr: string): string {
  return '0x' + '0'.repeat(24) + addr.slice(2);
}

function encodeOwners(owners: string[]): string {
  const words = [
    (32).toString(16).padStart(64, '0'),
    owners.length.toString(16).padStart(64, '0'),
    ...owners.map((o) => '0'.repeat(24) + o.slice(2)),
  ];
  return '0x' + words.join('');
}

function watchRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    safe_address: SAFE,
    label: 'Foundation treasury Safe',
    chain_id: 50,
    stale_after_seconds: 259200,
    signer_inactive_after_seconds: 2592000,
    severity: 'warning',
    is_active: true,
    last_checked_block: 8100,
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
    topics: [APPROVE_HASH_TOPIC0, TX_HASH, topicForAddress(OWNER_A)],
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

interface MockOpts {
  staleRows?: any[];
  idleSignerRows?: any[];
}

function makeCtx(
  rows: any[],
  rpcHandler: (method: string, params: any[]) => { status?: number; body?: unknown } = () => ({
    body: { jsonrpc: '2.0', id: 1, result: null },
  }),
  opts: MockOpts = {}
): MockCtx {
  const updates: Array<{ sql: string; params: unknown[] }> = [];
  const queryFn = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('SELECT') && sql.includes('FROM skynet.multisig_watches')) {
      return { rows };
    }
    if (sql.includes('SELECT') && sql.includes('FROM skynet.multisig_queued_txs')) {
      return { rows: opts.staleRows ?? [] };
    }
    if (sql.includes('SELECT') && sql.includes('FROM skynet.multisig_signers')) {
      return { rows: opts.idleSignerRows ?? [] };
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

/** Standard handler: tip + owners + empty (or given) logs. */
function stdHandler(logs: unknown[] = []) {
  return (method: string) => {
    if (method === 'eth_blockNumber') return rpcOk('0x' + TIP.toString(16));
    if (method === 'eth_call') return rpcOk(encodeOwners([OWNER_A, OWNER_B]));
    return rpcOk(logs);
  };
}

const urlForChain = (chainId: number) =>
  chainId === 50 ? 'https://rpc.example.com' : chainId === 51 ? 'https://apothem.example.com' : null;

describe('SAFE_EVENTS registry', () => {
  it('derives the well-known topic0 for the three Safe operational events', () => {
    expect(SAFE_EVENTS.approveHash.topic0).toBe(APPROVE_HASH_TOPIC0);
    expect(SAFE_EVENTS.executionSuccess.topic0).toBe(EXECUTION_SUCCESS_TOPIC0);
    expect(SAFE_EVENTS.executionFailure.topic0).toBe(EXECUTION_FAILURE_TOPIC0);
  });
});

describe('decodeOwnersResult', () => {
  it('decodes an ABI-encoded address[] from getOwners()', () => {
    expect(decodeOwnersResult(encodeOwners([OWNER_A, OWNER_B]))).toEqual([OWNER_A, OWNER_B]);
    expect(decodeOwnersResult(encodeOwners([]))).toEqual([]);
  });

  it('rejects malformed results instead of trusting them', () => {
    expect(decodeOwnersResult('0x1234')).toBeNull();
    expect(decodeOwnersResult('not-hex')).toBeNull();
    expect(decodeOwnersResult(null)).toBeNull();
    // declared length mismatch with the actual word count
    expect(decodeOwnersResult(encodeOwners([OWNER_A]) + 'ff'.repeat(32))).toBeNull();
    // non-address word (non-zero padding)
    expect(
      decodeOwnersResult(
        '0x' +
          (32).toString(16).padStart(64, '0') +
          (1).toString(16).padStart(64, '0') +
          'ff'.repeat(32)
      )
    ).toBeNull();
  });
});

describe('pollMultisigWatches', () => {
  let ctx: MockCtx;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('refreshes owners, records approvals and advances the cursor', async () => {
    ctx = makeCtx([watchRow()], stdHandler([makeLog()]));

    const summary = await pollMultisigWatches({
      queryFn: ctx.queryFn,
      fetchImpl: ctx.fetchImpl as any,
      fireFn: ctx.fireFn,
      rpcUrlForChain: urlForChain,
    });

    expect(summary.activeWatches).toBe(1);
    expect(summary.logsMatched).toBe(1);
    expect(summary.approvals).toBe(1);
    expect(summary.errored).toBe(0);

    // eth_getLogs filter carries all three operational topics (OR semantics)
    const getLogsCall = ctx.fetchImpl.mock.calls
      .map((c: any) => JSON.parse(c[1].body))
      .find((b: any) => b.method === 'eth_getLogs')!;
    expect(getLogsCall.params[0].address).toBe(SAFE);
    expect(getLogsCall.params[0].fromBlock).toBe('0x' + (8101).toString(16));
    expect(getLogsCall.params[0].toBlock).toBe('0x' + CONFIRMED_TIP.toString(16));
    expect(getLogsCall.params[0].topics[0]).toEqual([
      APPROVE_HASH_TOPIC0,
      EXECUTION_SUCCESS_TOPIC0,
      EXECUTION_FAILURE_TOPIC0,
    ]);

    // owner set refreshed via getOwners()
    const ownerUpserts = ctx.updates.filter((u) =>
      u.sql.includes('INSERT INTO skynet.multisig_signers')
    );
    expect(ownerUpserts.map((u) => u.params[1])).toEqual(
      expect.arrayContaining([OWNER_A, OWNER_B])
    );

    // queued tx upserted, approving signer marked active
    const queueUpsert = ctx.updates.find((u) =>
      u.sql.includes('INSERT INTO skynet.multisig_queued_txs')
    );
    expect(queueUpsert!.params).toEqual([1, TX_HASH]);
    const signerActivity = ctx.updates.find(
      (u) =>
        u.sql.includes('INSERT INTO skynet.multisig_signers') && u.sql.includes('last_active_at')
    );
    expect(signerActivity!.params).toEqual([1, OWNER_A]);

    // cursor advanced to the scanned tip
    const cursorUpdate = ctx.updates.find((u) => u.sql.includes('last_checked_block'));
    expect(cursorUpdate!.params).toEqual([1, CONFIRMED_TIP]);
  });

  it('closes the queued tx on ExecutionSuccess / ExecutionFailure', async () => {
    ctx = makeCtx(
      [watchRow()],
      stdHandler([
        makeLog({ topics: [EXECUTION_SUCCESS_TOPIC0, TX_HASH] }),
        makeLog({ topics: [EXECUTION_FAILURE_TOPIC0, '0x' + 'd'.repeat(64)] }),
      ])
    );

    const summary = await pollMultisigWatches({
      queryFn: ctx.queryFn,
      fetchImpl: ctx.fetchImpl as any,
      fireFn: ctx.fireFn,
      rpcUrlForChain: urlForChain,
    });

    expect(summary.executions).toBe(2);
    expect(summary.approvals).toBe(0);
    const executions = ctx.updates.filter(
      (u) => u.sql.includes('multisig_queued_txs') && u.sql.includes('executed_at')
    );
    expect(executions).toHaveLength(2);
    expect(executions[0]!.params).toEqual([1, TX_HASH]);
  });

  it('fires one stale-tx alert per open tx past the threshold and stamps it', async () => {
    ctx = makeCtx([watchRow()], stdHandler(), {
      staleRows: [
        { id: 11, safe_tx_hash: TX_HASH, age_seconds: 300000 },
        { id: 12, safe_tx_hash: '0x' + 'e'.repeat(64), age_seconds: 400000 },
      ],
    });

    const summary = await pollMultisigWatches({
      queryFn: ctx.queryFn,
      fetchImpl: ctx.fetchImpl as any,
      fireFn: ctx.fireFn,
      rpcUrlForChain: urlForChain,
    });

    expect(summary.staleAlerts).toBe(2);
    expect(ctx.fireFn).toHaveBeenCalledTimes(2);
    expect(ctx.fireFn.mock.calls[0]![0]).toMatchObject({
      watchId: 1,
      label: 'Foundation treasury Safe',
      safeAddress: SAFE,
      kind: 'stale_tx',
      severity: 'warning',
      subject: TX_HASH,
      ageHours: Math.floor(300000 / 3600),
    });
    const stamps = ctx.updates.filter((u) => u.sql.includes('stale_alerted_at = NOW()'));
    expect(stamps.map((u) => u.params[0])).toEqual([11, 12]);
  });

  it('fires one signer-inactive alert per idle signer past the threshold', async () => {
    ctx = makeCtx([watchRow({ severity: 'critical' })], stdHandler(), {
      idleSignerRows: [{ id: 7, signer_address: OWNER_B, age_seconds: 3000000 }],
    });

    const summary = await pollMultisigWatches({
      queryFn: ctx.queryFn,
      fetchImpl: ctx.fetchImpl as any,
      fireFn: ctx.fireFn,
      rpcUrlForChain: urlForChain,
    });

    expect(summary.signerAlerts).toBe(1);
    expect(ctx.fireFn).toHaveBeenCalledTimes(1);
    expect(ctx.fireFn.mock.calls[0]![0]).toMatchObject({
      watchId: 1,
      kind: 'signer_inactive',
      severity: 'critical',
      subject: OWNER_B,
      ageHours: Math.floor(3000000 / 3600),
    });
    const stamps = ctx.updates.filter((u) => u.sql.includes('inactive_alerted_at = NOW()'));
    expect(stamps.map((u) => u.params[0])).toEqual([7]);
  });

  it('marks the watch errored on RPC 502 and does not advance the cursor', async () => {
    ctx = makeCtx([watchRow()], (method) =>
      method === 'eth_blockNumber'
        ? rpcOk('0x' + TIP.toString(16))
        : method === 'eth_call'
          ? rpcOk(encodeOwners([OWNER_A]))
          : { status: 502 }
    );

    const summary = await pollMultisigWatches({
      queryFn: ctx.queryFn,
      fetchImpl: ctx.fetchImpl as any,
      fireFn: ctx.fireFn,
      rpcUrlForChain: urlForChain,
    });

    expect(summary.errored).toBe(1);
    expect(ctx.fireFn).not.toHaveBeenCalled();
    const errUpdate = ctx.updates.find((u) => u.sql.includes('consecutive_failures + 1'));
    expect(String(errUpdate!.params[1])).toContain('HTTP 502');
    // cursor untouched — the same range is retried next cycle
    expect(ctx.updates.find((u) => u.sql.includes('last_checked_block'))).toBeUndefined();
  });

  it('marks the watch errored when getOwners() returns malformed data', async () => {
    ctx = makeCtx([watchRow()], (method) => {
      if (method === 'eth_blockNumber') return rpcOk('0x' + TIP.toString(16));
      if (method === 'eth_call') return rpcOk('0xdeadbeef');
      return rpcOk([]);
    });

    const summary = await pollMultisigWatches({
      queryFn: ctx.queryFn,
      fetchImpl: ctx.fetchImpl as any,
      fireFn: ctx.fireFn,
      rpcUrlForChain: urlForChain,
    });

    expect(summary.errored).toBe(1);
    const errUpdate = ctx.updates.find((u) => u.sql.includes('consecutive_failures + 1'));
    expect(String(errUpdate!.params[1])).toContain('malformed');
    const methods = ctx.fetchImpl.mock.calls.map((c: any) => JSON.parse(c[1].body).method);
    expect(methods).not.toContain('eth_getLogs');
  });

  it('marks watches errored when eth_blockNumber fails (RPC unreachable)', async () => {
    ctx = makeCtx([watchRow()], () => ({ status: 403 }));

    const summary = await pollMultisigWatches({
      queryFn: ctx.queryFn,
      fetchImpl: ctx.fetchImpl as any,
      fireFn: ctx.fireFn,
      rpcUrlForChain: urlForChain,
    });

    expect(summary.errored).toBe(1);
    expect(ctx.updates.some((u) => u.sql.includes('consecutive_failures + 1'))).toBe(true);
  });

  it('marks watches on unsupported chains errored without any RPC call', async () => {
    ctx = makeCtx([watchRow({ chain_id: 999 })]);

    const summary = await pollMultisigWatches({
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
    ctx = makeCtx([watchRow({ last_checked_block: 100 })], stdHandler());

    await pollMultisigWatches({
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

  it('skips hostile logs whose topics fail validation', async () => {
    ctx = makeCtx(
      [watchRow()],
      stdHandler([
        makeLog({ topics: [APPROVE_HASH_TOPIC0, '<script>', topicForAddress(OWNER_A)] }),
        makeLog({ topics: [EXECUTION_SUCCESS_TOPIC0] }),
        'garbage',
      ])
    );

    const summary = await pollMultisigWatches({
      queryFn: ctx.queryFn,
      fetchImpl: ctx.fetchImpl as any,
      fireFn: ctx.fireFn,
      rpcUrlForChain: urlForChain,
    });

    expect(summary.logsMatched).toBe(0);
    expect(
      ctx.updates.find((u) => u.sql.includes('INSERT INTO skynet.multisig_queued_txs'))
    ).toBeUndefined();
  });

  it('returns tableMissing when migration 161 is not applied', async () => {
    const queryFn = vi.fn(async () => {
      throw new Error('relation "skynet.multisig_watches" does not exist');
    });

    const summary = await pollMultisigWatches({ queryFn });
    expect(summary.tableMissing).toBe(true);
    expect(summary.activeWatches).toBe(0);
  });

  it('isolates a failing watch so other watches still poll', async () => {
    const rows = [
      watchRow({ id: 1 }),
      watchRow({ id: 2, label: 'second', safe_address: '0x' + 'f'.repeat(40) }),
    ];
    ctx = makeCtx(rows, (method, params) => {
      if (method === 'eth_blockNumber') return rpcOk('0x' + TIP.toString(16));
      if (method === 'eth_call') {
        if (params[0].to === SAFE) return { status: 500 };
        return rpcOk(encodeOwners([OWNER_A]));
      }
      return rpcOk([makeLog()]);
    });

    const summary = await pollMultisigWatches({
      queryFn: ctx.queryFn,
      fetchImpl: ctx.fetchImpl as any,
      fireFn: ctx.fireFn,
      rpcUrlForChain: urlForChain,
    });

    expect(summary.errored).toBe(1);
    expect(summary.approvals).toBe(1);
    const errUpdate = ctx.updates.find((u) => u.sql.includes('consecutive_failures + 1'));
    expect(String(errUpdate!.params[1])).toContain('HTTP 500');
  });
});

describe('rowToWatch', () => {
  it('maps snake_case rows to the MultisigWatch shape', () => {
    const w: MultisigWatch = rowToWatch(watchRow());
    expect(w.id).toBe(1);
    expect(w.safeAddress).toBe(SAFE);
    expect(w.chainId).toBe(50);
    expect(w.staleAfterSeconds).toBe(259200);
    expect(w.signerInactiveAfterSeconds).toBe(2592000);
    expect(w.severity).toBe('warning');
    expect(w.lastCheckedBlock).toBe(8100);
  });

  it('applies defaults for missing thresholds', () => {
    const w = rowToWatch(watchRow({
      stale_after_seconds: null,
      signer_inactive_after_seconds: null,
      severity: null,
    }));
    expect(w.staleAfterSeconds).toBe(259200);
    expect(w.signerInactiveAfterSeconds).toBe(2592000);
    expect(w.severity).toBe('warning');
  });
});
