import { describe, it, expect } from 'vitest';
import {
  decodeSwapCall,
  detectSandwiches,
  pairKeyOf,
  parseBlockSwaps,
  NATIVE_TOKEN,
  type SwapTx,
} from '@/lib/sandwich-detector';

// Valid-format addresses / hashes used across the fixtures (all lowercase).
const TOKEN_A = '0x' + '11'.repeat(20);
const TOKEN_B = '0x' + '22'.repeat(20);
const ATTACKER = '0x' + 'aa'.repeat(20);
const VICTIM = '0x' + 'bb'.repeat(20);
const OTHER = '0x' + 'cc'.repeat(20);
const ROUTER = '0x' + 'dd'.repeat(20);
const BLOCK_HASH = '0x' + 'ab'.repeat(32);
const HASH_1 = '0x' + '01'.repeat(32);
const HASH_2 = '0x' + '02'.repeat(32);
const HASH_3 = '0x' + '03'.repeat(32);
const HASH_4 = '0x' + '04'.repeat(32);

// ──────────────────────────────────────────────────────────────
// Calldata builders
// ──────────────────────────────────────────────────────────────

function word(n: number | bigint): string {
  return n.toString(16).padStart(64, '0');
}

function addrWord(a: string): string {
  return '0'.repeat(24) + a.slice(2);
}

/** swapExactTokensForTokens(uint256,uint256,address[],address,uint256) */
function swapExactTokensForTokens(path: string[], amountIn: bigint = 1000n): string {
  const head = word(amountIn) + word(0) + word(0xa0) + addrWord(ATTACKER) + word(999999);
  const tail = word(path.length) + path.map(addrWord).join('');
  return '0x38ed1739' + head + tail;
}

/** swapExactETHForTokens(uint256,address[],address,uint256) */
function swapExactETHForTokens(path: string[]): string {
  const head = word(0) + word(0x80) + addrWord(ATTACKER) + word(999999);
  const tail = word(path.length) + path.map(addrWord).join('');
  return '0x7ff36ab5' + head + tail;
}

/** swapExactTokensForETH(uint256,uint256,address[],address,uint256) */
function swapExactTokensForETH(path: string[], amountIn: bigint = 500n): string {
  const head = word(amountIn) + word(0) + word(0xa0) + addrWord(ATTACKER) + word(999999);
  const tail = word(path.length) + path.map(addrWord).join('');
  return '0x18cbafe5' + head + tail;
}

// ──────────────────────────────────────────────────────────────
// SwapTx fixture builder (for detectSandwiches)
// ──────────────────────────────────────────────────────────────

let autoPos = 0;
function swap(overrides: Partial<SwapTx> & { hash: string }): SwapTx {
  const tokenIn = overrides.tokenIn ?? TOKEN_A;
  const tokenOut = overrides.tokenOut ?? TOKEN_B;
  return {
    hash: overrides.hash,
    from: overrides.from ?? VICTIM,
    to: overrides.to ?? ROUTER,
    gasPriceWei: overrides.gasPriceWei ?? '100',
    position: overrides.position ?? autoPos++,
    blockNumber: overrides.blockNumber ?? 100,
    tokenIn,
    tokenOut,
    amountIn: overrides.amountIn ?? null,
    pairKey: pairKeyOf(tokenIn, tokenOut),
    direction: tokenIn <= tokenOut ? 'forward' : 'reverse',
    methodId: overrides.methodId ?? '0x38ed1739',
  };
}



describe('decodeSwapCall', () => {
  it('decodes swapExactTokensForTokens path endpoints and amountIn', () => {
    const decoded = decodeSwapCall(swapExactTokensForTokens([TOKEN_A, TOKEN_B], 12345n));
    expect(decoded).toEqual({
      methodId: '0x38ed1739',
      tokenIn: TOKEN_A,
      tokenOut: TOKEN_B,
      amountIn: '12345',
    });
  });

  it('decodes swapExactETHForTokens with the native token as input', () => {
    const decoded = decodeSwapCall(swapExactETHForTokens([TOKEN_B, TOKEN_A]));
    expect(decoded).toEqual({
      methodId: '0x7ff36ab5',
      tokenIn: NATIVE_TOKEN,
      tokenOut: TOKEN_A,
      amountIn: null,
    });
  });

  it('decodes swapExactTokensForETH with the native token as output', () => {
    const decoded = decodeSwapCall(swapExactTokensForETH([TOKEN_A, TOKEN_B], 777n));
    expect(decoded).toEqual({
      methodId: '0x18cbafe5',
      tokenIn: TOKEN_A,
      tokenOut: NATIVE_TOKEN,
      amountIn: '777',
    });
  });

  it('decodes multi-hop paths by their endpoints', () => {
    const hop = '0x' + '33'.repeat(20);
    const decoded = decodeSwapCall(swapExactTokensForTokens([TOKEN_A, hop, TOKEN_B]));
    expect(decoded?.tokenIn).toBe(TOKEN_A);
    expect(decoded?.tokenOut).toBe(TOKEN_B);
  });

  it('returns null for unrecognized selectors', () => {
    expect(decodeSwapCall('0xdeadbeef' + word(0))).toBeNull();
  });

  it('returns null for truncated calldata', () => {
    expect(decodeSwapCall('0x38ed1739')).toBeNull();
    expect(decodeSwapCall(swapExactTokensForTokens([TOKEN_A, TOKEN_B]).slice(0, 40))).toBeNull();
  });

  it('returns null for hostile path offsets and implausible path lengths', () => {
    // Offset pointing past the end of the calldata.
    const badOffset = '0x38ed1739' + word(1000n) + word(0) + word(0xffffff) + addrWord(ATTACKER) + word(1);
    expect(decodeSwapCall(badOffset)).toBeNull();

    // Path length of 1 is not a route.
    const head = word(1n) + word(0) + word(0xa0) + addrWord(ATTACKER) + word(1);
    const tail = word(1) + addrWord(TOKEN_A);
    expect(decodeSwapCall('0x38ed1739' + head + tail)).toBeNull();
  });

  it('returns null for non-string input', () => {
    expect(decodeSwapCall(undefined)).toBeNull();
    expect(decodeSwapCall(null)).toBeNull();
    expect(decodeSwapCall(42)).toBeNull();
  });
});

describe('parseBlockSwaps', () => {
  function blockRaw(txs: unknown[]) {
    return { number: '0x64', hash: BLOCK_HASH, transactions: txs };
  }

  function txRaw(overrides: Record<string, unknown>) {
    return {
      hash: HASH_1,
      from: VICTIM,
      to: ROUTER,
      gasPrice: '0x64',
      input: '0x',
      ...overrides,
    };
  }

  it('extracts swaps with position, pair key and direction', () => {
    const parsed = parseBlockSwaps(
      blockRaw([
        txRaw({ hash: HASH_1, input: swapExactTokensForTokens([TOKEN_A, TOKEN_B]) }),
        txRaw({ hash: HASH_2, input: swapExactTokensForTokens([TOKEN_B, TOKEN_A]) }),
      ]),
    );
    expect(parsed?.blockNumber).toBe(100);
    expect(parsed?.swaps).toHaveLength(2);
    const [first, second] = parsed!.swaps;
    expect(first).toMatchObject({
      hash: HASH_1,
      position: 0,
      pairKey: pairKeyOf(TOKEN_A, TOKEN_B),
      direction: 'forward',
      gasPriceWei: '100',
    });
    expect(second).toMatchObject({ position: 1, direction: 'reverse' });
  });

  it('skips non-swap transactions but keeps their positions', () => {
    const parsed = parseBlockSwaps(
      blockRaw([
        txRaw({ hash: HASH_1, input: '0xa9059cbb' + word(0) }), // ERC-20 transfer
        txRaw({ hash: HASH_2, input: swapExactTokensForTokens([TOKEN_A, TOKEN_B]) }),
      ]),
    );
    expect(parsed?.swaps).toHaveLength(1);
    expect(parsed?.swaps[0]?.position).toBe(1);
  });

  it('returns null for pending blocks (no hash) and malformed payloads', () => {
    expect(parseBlockSwaps({ number: '0x64', transactions: [] })).toBeNull();
    expect(parseBlockSwaps(null)).toBeNull();
    expect(parseBlockSwaps('nope')).toBeNull();
  });

  it('restricts extraction to watched routers when configured', () => {
    const otherRouter = '0x' + 'ee'.repeat(20);
    const raw = blockRaw([
      txRaw({ hash: HASH_1, to: ROUTER, input: swapExactTokensForTokens([TOKEN_A, TOKEN_B]) }),
      txRaw({ hash: HASH_2, to: otherRouter, input: swapExactTokensForTokens([TOKEN_A, TOKEN_B]) }),
    ]);
    expect(parseBlockSwaps(raw, [ROUTER])?.swaps.map((s) => s.hash)).toEqual([HASH_1]);
    expect(parseBlockSwaps(raw, [])?.swaps).toHaveLength(2);
  });
});

describe('pairKeyOf', () => {
  it('is order-independent and deterministic', () => {
    expect(pairKeyOf(TOKEN_A, TOKEN_B)).toBe(pairKeyOf(TOKEN_B, TOKEN_A));
    expect(pairKeyOf(TOKEN_A, TOKEN_B)).toBe(`${TOKEN_A}|${TOKEN_B}`);
  });
});

describe('detectSandwiches', () => {
  it('flags the classic bracket pattern with full confidence', () => {
    const events = detectSandwiches([
      swap({ hash: HASH_1, from: ATTACKER, gasPriceWei: '200' }), // frontrun, forward
      swap({ hash: HASH_2, from: VICTIM, gasPriceWei: '100' }), // victim, forward
      swap({ hash: HASH_3, from: ATTACKER, gasPriceWei: '50', tokenIn: TOKEN_B, tokenOut: TOKEN_A }), // backrun
    ]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      attacker: ATTACKER,
      victim: VICTIM,
      blockNumber: 100,
      frontrunTxHash: HASH_1,
      victimTxHash: HASH_2,
      backrunTxHash: HASH_3,
      confidence: 100,
      severity: 'critical',
    });
  });

  it('flags the pattern in the reverse direction too', () => {
    const events = detectSandwiches([
      swap({ hash: HASH_1, from: ATTACKER, tokenIn: TOKEN_B, tokenOut: TOKEN_A }),
      swap({ hash: HASH_2, from: VICTIM, tokenIn: TOKEN_B, tokenOut: TOKEN_A }),
      swap({ hash: HASH_3, from: ATTACKER }),
    ]);
    expect(events).toHaveLength(1);
    expect(events[0]?.details.direction).toBe('reverse');
  });

  it('does not flag when the bracket legs come from different senders', () => {
    const events = detectSandwiches([
      swap({ hash: HASH_1, from: OTHER, gasPriceWei: '200' }),
      swap({ hash: HASH_2, from: VICTIM, gasPriceWei: '100' }),
      swap({ hash: HASH_3, from: ATTACKER, tokenIn: TOKEN_B, tokenOut: TOKEN_A }),
    ]);
    expect(events).toHaveLength(0);
  });

  it('does not flag two same-direction swaps without a closing leg', () => {
    const events = detectSandwiches([
      swap({ hash: HASH_1, from: ATTACKER }),
      swap({ hash: HASH_2, from: VICTIM }),
    ]);
    expect(events).toHaveLength(0);
  });

  it('does not flag when the attacker legs do not bracket the victim', () => {
    const events = detectSandwiches([
      swap({ hash: HASH_1, from: ATTACKER }),
      swap({ hash: HASH_2, from: ATTACKER, tokenIn: TOKEN_B, tokenOut: TOKEN_A }),
      swap({ hash: HASH_3, from: VICTIM }), // victim after both legs
    ]);
    expect(events).toHaveLength(0);
  });

  it('drops findings below the minimum confidence', () => {
    // No gas signals (frontrun cheaper than victim, backrun pricier) and a
    // non-exclusive bracket: base 50 only.
    const events = detectSandwiches([
      swap({ hash: HASH_1, from: ATTACKER, gasPriceWei: '50' }),
      swap({ hash: HASH_2, from: VICTIM, gasPriceWei: '100' }),
      swap({ hash: HASH_4, from: OTHER, gasPriceWei: '100' }), // same-pair noise inside the bracket
      swap({ hash: HASH_3, from: ATTACKER, gasPriceWei: '150', tokenIn: TOKEN_B, tokenOut: TOKEN_A }),
    ]);
    expect(events).toHaveLength(0);
  });

  it('keeps a partial-signal bracket as a warning', () => {
    // Frontrun outbids the victim (+20) but the backrun is pricier and the
    // bracket is not exclusive: 50 + 20 = 70. The noise swap runs in the
    // opposite direction so it cannot surface as a second victim.
    const events = detectSandwiches([
      swap({ hash: HASH_1, from: ATTACKER, gasPriceWei: '200' }),
      swap({ hash: HASH_2, from: VICTIM, gasPriceWei: '100' }),
      swap({ hash: HASH_4, from: OTHER, gasPriceWei: '100', tokenIn: TOKEN_B, tokenOut: TOKEN_A }),
      swap({ hash: HASH_3, from: ATTACKER, gasPriceWei: '150', tokenIn: TOKEN_B, tokenOut: TOKEN_A }),
    ]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ confidence: 70, severity: 'warning' });
  });

  it('keeps exactly one event per victim when several attackers bracket it', () => {
    const attacker2 = '0x' + 'ff'.repeat(20);
    // A1 legs at positions 0/4, A2 legs at 1/3, victim at 2. A1's wide
    // bracket also captures A2's frontrun leg, so that leg surfaces as a
    // second victim — but the real victim must map to exactly one event.
    const events = detectSandwiches([
      swap({ hash: HASH_1, from: ATTACKER, gasPriceWei: '200', position: 0 }),
      swap({ hash: HASH_4, from: attacker2, gasPriceWei: '90', position: 1 }),
      swap({ hash: HASH_2, from: VICTIM, gasPriceWei: '100', position: 2 }),
      swap({ hash: HASH_3, from: attacker2, gasPriceWei: '80', tokenIn: TOKEN_B, tokenOut: TOKEN_A, position: 3 }),
      swap({ hash: HASH_4.replace('04', '05'), from: ATTACKER, gasPriceWei: '50', tokenIn: TOKEN_B, tokenOut: TOKEN_A, position: 4 }),
    ]);
    expect(events.filter((e) => e.victimTxHash === HASH_2)).toHaveLength(1);
  });

  it('requires at least three swaps per pair', () => {
    expect(detectSandwiches([swap({ hash: HASH_1 })])).toHaveLength(0);
    expect(
      detectSandwiches([
        swap({ hash: HASH_1, from: ATTACKER }),
        swap({ hash: HASH_2, from: ATTACKER, tokenIn: TOKEN_B, tokenOut: TOKEN_A }),
      ]),
    ).toHaveLength(0);
  });
});
