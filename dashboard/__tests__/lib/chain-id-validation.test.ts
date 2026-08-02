import { describe, it, expect } from 'vitest';
import {
  MAX_CHAIN_ID,
  isValidChainId,
  parseChainIdParam,
  parseChainIdsParam,
} from '@/lib/validation';

/**
 * #981 — an oversized `chainId` query parameter returned HTTP 500 instead of 400.
 *
 * Root cause: `Number('9'.repeat(21))` is `1e21`, and `Number.isInteger(1e21)` is
 * **true**. Six /api/v1/stats/* routes guarded only with `Number.isInteger(n) && n > 0`,
 * so the value passed validation, reached a `bigint` comparison, and Postgres's
 * out-of-range error surfaced as a 500.
 *
 * Confirmed live before the fix — all six returned 500 for chainId=999999999999999999999:
 *   chain-tip, block-propagation, xdpos-panel (singular `chainId`)
 *   observed-producers, node-advancement, node-baselines (plural `chainIds`)
 */
describe('#981 chain-id bounds', () => {
  it('is the exact value that defeated Number.isInteger', () => {
    const oversized = Number('999999999999999999999');
    // The premise of the bug: the old guard accepted this.
    expect(Number.isInteger(oversized)).toBe(true);
    expect(oversized > 0).toBe(true);
    // The fix rejects it.
    expect(isValidChainId(oversized)).toBe(false);
  });

  it('rejects values past Postgres integer range', () => {
    expect(isValidChainId(MAX_CHAIN_ID)).toBe(true);
    expect(isValidChainId(MAX_CHAIN_ID + 1)).toBe(false);
    expect(isValidChainId(Number.MAX_SAFE_INTEGER)).toBe(false);
    expect(isValidChainId(Infinity)).toBe(false);
    expect(isValidChainId(NaN)).toBe(false);
  });

  it('still accepts every chain id this fleet actually reports', () => {
    for (const id of [50, 51, 747, 5151, 6161, 20250, 20777, 20931, 34093, 87637, 550055, 919191]) {
      expect(isValidChainId(id), `chain ${id} must remain valid`).toBe(true);
    }
  });

  it('parseChainIdParam turns the overflow into a rejectable null, not a number', () => {
    expect(parseChainIdParam('999999999999999999999')).toBeNull();
    expect(parseChainIdParam('abc')).toBeNull();
    expect(parseChainIdParam('-1')).toBeNull();
    expect(parseChainIdParam('0')).toBeNull();
    expect(parseChainIdParam(null)).toBeNull();
    expect(parseChainIdParam('')).toBeNull();
    expect(parseChainIdParam('20931')).toBe(20931);
  });

  it('parseChainIdsParam rejects the whole list if any entry is invalid', () => {
    // A partial parse would silently answer a different question than asked.
    expect(parseChainIdsParam('50,999999999999999999999')).toBeNull();
    expect(parseChainIdsParam('50,abc')).toBeNull();
    expect(parseChainIdsParam('50,51,747')).toEqual([50, 51, 747]);
    expect(parseChainIdsParam(null)).toBeNull();
    expect(parseChainIdsParam(',,')).toBeNull();
  });
});
