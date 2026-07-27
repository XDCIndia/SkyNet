/**
 * Unit tests for lib/tx-simulation.ts (#688): the pure diff-parsing and
 * summary helpers, plus the simulation runner with a mocked fetch (rich
 * debug_traceCall path, eth_call fallback, revert decode, and the graceful
 * 'unavailable' degradations). DB-backed persistence is not exercised here.
 */

import { describe, it, expect } from 'vitest';
import {
  extractTxHash,
  formatWeiDelta,
  hexQuantityToDecimal,
  parsePrestateDiff,
  simulateTransactionImpact,
  summarizeImpact,
  weiDelta,
  type TxImpactPreview,
} from '@/lib/tx-simulation';

const TX_HASH = '0x' + 'ab'.repeat(32);
const FROM = '0x' + '11'.repeat(20);
const TO = '0x' + '22'.repeat(20);

function makeTx(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    hash: TX_HASH,
    from: FROM,
    to: TO,
    value: '0xde0b6b3a7640000', // 1 XDC
    input: '0xa9059cbb',
    gas: '0x5208',
    gasPrice: '0x3b9aca00',
    blockNumber: '0x64', // 100
    ...overrides,
  };
}

/** Build a fetch mock that answers JSON-RPC calls by method, in order. */
function mockFetch(handlers: Record<string, (params: unknown[]) => Record<string, unknown>>) {
  const calls: Array<{ method: string; params: unknown[] }> = [];
  const fetchImpl = (async (_url: unknown, init?: { body?: string }) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    calls.push({ method: body.method, params: body.params });
    const handler = handlers[body.method];
    const payload = handler ? handler(body.params) : { error: { message: 'method not found' } };
    return {
      ok: true,
      json: async () => ({ jsonrpc: '2.0', id: body.id, ...payload }),
    } as Response;
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe('hexQuantityToDecimal', () => {
  it('converts hex quantities to decimal strings', () => {
    expect(hexQuantityToDecimal('0x0')).toBe('0');
    expect(hexQuantityToDecimal('0xde0b6b3a7640000')).toBe('1000000000000000000');
  });

  it('rejects malformed input', () => {
    expect(hexQuantityToDecimal('not-hex')).toBeNull();
    expect(hexQuantityToDecimal(42)).toBeNull();
    expect(hexQuantityToDecimal(null)).toBeNull();
    expect(hexQuantityToDecimal('0x')).toBeNull();
  });
});

describe('weiDelta', () => {
  it('computes signed differences', () => {
    expect(weiDelta('100', '250')).toBe('150');
    expect(weiDelta('250', '100')).toBe('-150');
    expect(weiDelta('bad', '100')).toBe('0');
  });
});

describe('parsePrestateDiff', () => {
  it('extracts balance changes, nonce, code and storage diffs', () => {
    const { balanceChanges, stateDiff } = parsePrestateDiff({
      pre: {
        [FROM]: { balance: '0x64', nonce: '0x1', code: '0x', storage: { '0x00': '0x01' } },
        [TO]: { balance: '0x0', code: '0x6000' },
      },
      post: {
        [FROM]: { balance: '0x32', nonce: '0x2', code: '0x', storage: { '0x00': '0x01', '0x01': '0x02' } },
        [TO]: { balance: '0x32', code: '0x6000' },
      },
    });

    expect(balanceChanges).toEqual([
      { address: FROM, beforeWei: '100', afterWei: '50', deltaWei: '-50' },
      { address: TO, beforeWei: '0', afterWei: '50', deltaWei: '50' },
    ]);
    expect(stateDiff).toContainEqual({ address: FROM, field: 'nonce', before: '1', after: '2' });
    expect(stateDiff).toContainEqual({ address: FROM, field: 'storage', before: '1 slot(s)', after: '2 slot(s)' });
    // TO code unchanged → no code entry; TO nonce absent on both sides → none.
    expect(stateDiff.find((d) => d.field === 'code')).toBeUndefined();
  });

  it('treats accounts missing on one side as zero (created/destroyed)', () => {
    const { balanceChanges } = parsePrestateDiff({
      pre: {},
      post: { [TO]: { balance: '0x64' } },
    });
    expect(balanceChanges).toEqual([
      { address: TO, beforeWei: '0', afterWei: '100', deltaWei: '100' },
    ]);
  });

  it('returns empty diffs for malformed traces', () => {
    expect(parsePrestateDiff(null)).toEqual({ balanceChanges: [], stateDiff: [] });
    expect(parsePrestateDiff({ pre: null, post: {} })).toEqual({ balanceChanges: [], stateDiff: [] });
  });
});

describe('formatWeiDelta', () => {
  it('renders XDC-denominated signed deltas', () => {
    expect(formatWeiDelta('1000000000000000000')).toBe('+1 XDC');
    expect(formatWeiDelta('-2500000000000000000')).toBe('-2.5 XDC');
    expect(formatWeiDelta('0')).toBe('0 XDC');
    expect(formatWeiDelta('42')).toBe('+42 wei');
  });
});

describe('summarizeImpact', () => {
  const base: TxImpactPreview = {
    txHash: TX_HASH,
    chainId: 50,
    from: FROM,
    to: TO,
    valueWei: '1000000000000000000',
    blockNumber: 100,
    simulatedAtBlock: 99,
    method: 'debug_traceCall',
    execution: 'success',
    revertReason: null,
    balanceChanges: [
      { address: FROM, beforeWei: '1000000000000000000', afterWei: '0', deltaWei: '-1000000000000000000' },
    ],
    stateDiff: [{ address: TO, field: 'storage', before: '0 slot(s)', after: '1 slot(s)' }],
  };

  it('summarizes a successful trace with moves and state changes', () => {
    const summary = summarizeImpact(base);
    expect(summary).toContain('executes successfully');
    expect(summary).toContain('-1 XDC');
    expect(summary).toContain('1 state change(s)');
  });

  it('summarizes reverts with the decoded reason', () => {
    const summary = summarizeImpact({ ...base, execution: 'reverted', revertReason: 'insufficient balance' });
    expect(summary).toContain('would revert (insufficient balance)');
  });

  it('notes outcome-only simulations from the eth_call fallback', () => {
    const summary = summarizeImpact({ ...base, method: 'eth_call', balanceChanges: [], stateDiff: [] });
    expect(summary).toContain('no native balance moves');
    expect(summary).toContain('node lacks debug_traceCall');
  });
});

describe('extractTxHash', () => {
  it('recovers the first 32-byte hex hash from alert text', () => {
    expect(extractTxHash(`Transfer emitted by watched contract ${TO} at block 100 (tx ${TX_HASH}, log #0)`))
      .toBe(TX_HASH);
    expect(extractTxHash(`TX 0x${TX_HASH.slice(2).toUpperCase()}`)).toBe(TX_HASH);
  });

  it('returns null when no hash is present', () => {
    expect(extractTxHash('peer count below threshold')).toBeNull();
    expect(extractTxHash(null)).toBeNull();
    expect(extractTxHash(undefined)).toBeNull();
  });
});

describe('simulateTransactionImpact', () => {
  it('rejects invalid hashes without touching the RPC', async () => {
    const outcome = await simulateTransactionImpact('not-a-hash');
    expect(outcome.status).toBe('unavailable');
    if (outcome.status !== 'completed') expect(outcome.error).toContain('invalid transaction hash');
  });

  it('reports unavailable when no RPC is configured for the chain', async () => {
    const outcome = await simulateTransactionImpact(TX_HASH, {
      chainId: 999,
      rpcUrlForChain: () => null,
    });
    expect(outcome.status).toBe('unavailable');
    if (outcome.status !== 'completed') expect(outcome.error).toContain('no RPC configured');
  });

  it('reports unavailable when the transaction is not found', async () => {
    const { fetchImpl } = mockFetch({ eth_getTransactionByHash: () => ({ result: null }) });
    const outcome = await simulateTransactionImpact(TX_HASH, {
      fetchImpl,
      rpcUrlForChain: () => 'http://rpc.local',
    });
    expect(outcome.status).toBe('unavailable');
    if (outcome.status !== 'completed') expect(outcome.error).toContain('not found');
  });

  it('produces a full impact preview via debug_traceCall prestate diff', async () => {
    const { fetchImpl, calls } = mockFetch({
      eth_getTransactionByHash: () => ({ result: makeTx() }),
      debug_traceCall: () => ({
        result: {
          pre: { [FROM]: { balance: '0xde0b6b3a7640000' }, [TO]: { balance: '0x0' } },
          post: { [FROM]: { balance: '0x0' }, [TO]: { balance: '0xde0b6b3a7640000' } },
        },
      }),
    });
    const outcome = await simulateTransactionImpact(TX_HASH, {
      fetchImpl,
      rpcUrlForChain: () => 'http://rpc.local',
    });

    expect(outcome.status).toBe('completed');
    if (outcome.status === 'completed') {
      expect(outcome.preview.method).toBe('debug_traceCall');
      expect(outcome.preview.execution).toBe('success');
      expect(outcome.preview.blockNumber).toBe(100);
      expect(outcome.preview.simulatedAtBlock).toBe(99);
      expect(outcome.preview.balanceChanges).toHaveLength(2);
      expect(outcome.summary).toContain('executes successfully');
    }
    // The replay targets the parent block (100 - 1 = 0x63).
    const traceCall = calls.find((c) => c.method === 'debug_traceCall');
    expect(traceCall?.params[1]).toBe('0x63');
  });

  it('falls back to eth_call when debug_traceCall is unsupported', async () => {
    const { fetchImpl } = mockFetch({
      eth_getTransactionByHash: () => ({ result: makeTx() }),
      debug_traceCall: () => ({ error: { message: 'the method debug_traceCall does not exist' } }),
      eth_call: () => ({ result: '0x' }),
    });
    const outcome = await simulateTransactionImpact(TX_HASH, {
      fetchImpl,
      rpcUrlForChain: () => 'http://rpc.local',
    });

    expect(outcome.status).toBe('completed');
    if (outcome.status === 'completed') {
      expect(outcome.preview.method).toBe('eth_call');
      expect(outcome.preview.balanceChanges).toEqual([]);
      expect(outcome.summary).toContain('node lacks debug_traceCall');
    }
  });

  it('decodes the revert reason from a reverting eth_call fallback', async () => {
    // Error("insufficient balance") ABI-encoded
    const reason = 'insufficient balance';
    const reasonHex = Buffer.from(reason, 'utf8').toString('hex').padEnd(64, '0');
    const revertData =
      '0x08c379a0' +
      '0'.repeat(63) + '2' + // offset 32
      '0'.repeat(64 - reason.length.toString(16).length) + reason.length.toString(16) +
      reasonHex;
    const { fetchImpl } = mockFetch({
      eth_getTransactionByHash: () => ({ result: makeTx() }),
      debug_traceCall: () => ({ error: { message: 'method not found' } }),
      eth_call: () => ({ error: { message: 'execution reverted', data: revertData } }),
    });
    const outcome = await simulateTransactionImpact(TX_HASH, {
      fetchImpl,
      rpcUrlForChain: () => 'http://rpc.local',
    });

    expect(outcome.status).toBe('completed');
    if (outcome.status === 'completed') {
      expect(outcome.preview.execution).toBe('reverted');
      expect(outcome.preview.revertReason).toBe(reason);
    }
  });

  it('degrades to unavailable when state is pruned (both calls fail)', async () => {
    const { fetchImpl } = mockFetch({
      eth_getTransactionByHash: () => ({ result: makeTx() }),
      debug_traceCall: () => ({ error: { message: 'missing trie node' } }),
      eth_call: () => ({ error: { message: 'missing trie node' } }),
    });
    const outcome = await simulateTransactionImpact(TX_HASH, {
      fetchImpl,
      rpcUrlForChain: () => 'http://rpc.local',
    });

    expect(outcome.status).toBe('unavailable');
    if (outcome.status !== 'completed') expect(outcome.error).toContain('unavailable');
  });
});
