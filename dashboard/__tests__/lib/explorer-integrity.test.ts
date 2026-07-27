/**
 * Unit tests for lib/explorer-integrity.ts (#683)
 *
 * Covers the pure response parsing (Etherscan-style eth_getBlockByNumber
 * shapes), the canonical-head match assessment, the deterministic audit
 * sampler, and the audit verdict logic. Probing, persistence, and alerting
 * are thin wrappers and are not exercised here.
 */

import { describe, it, expect } from 'vitest';
import {
  assessAudit,
  assessHeadMatch,
  buildAuditSample,
  getIntegrityConfig,
  parseProxyBlockResponse,
  DEFAULT_CONFIRMATIONS,
  DEFAULT_SAMPLE_SIZE,
  DEFAULT_WINDOW_BLOCKS,
  type BlockSummary,
} from '@/lib/explorer-integrity';

const HASH_A = '0x' + 'aa'.repeat(32);
const HASH_B = '0x' + 'bb'.repeat(32);
const PARENT = '0x' + '11'.repeat(32);

function block(number: number, hash: string = HASH_A): BlockSummary {
  return { number, hash, parentHash: PARENT };
}

describe('parseProxyBlockResponse', () => {
  it('parses the Etherscan proxy block shape', () => {
    expect(
      parseProxyBlockResponse({
        jsonrpc: '2.0',
        id: 1,
        result: { number: '0x2faf080', hash: HASH_A, parentHash: PARENT },
      })
    ).toEqual({ number: 0x2faf080, hash: HASH_A, parentHash: PARENT });
  });

  it('lowercases mixed-case hashes', () => {
    const parsed = parseProxyBlockResponse({
      result: { number: '0x10', hash: HASH_A.toUpperCase().replace('0X', '0x'), parentHash: PARENT },
    });
    expect(parsed?.hash).toBe(HASH_A);
  });

  it('rejects a null result (height not indexed yet)', () => {
    expect(parseProxyBlockResponse({ jsonrpc: '2.0', id: 1, result: null })).toBeNull();
  });

  it('rejects error payloads and malformed results', () => {
    expect(parseProxyBlockResponse({ status: '0', message: 'NOTOK', result: 'Invalid API Key' })).toBeNull();
    expect(parseProxyBlockResponse({ result: { number: '0xZZ', hash: HASH_A, parentHash: PARENT } })).toBeNull();
    expect(parseProxyBlockResponse({ result: { number: '0x10', hash: 'not-a-hash', parentHash: PARENT } })).toBeNull();
    expect(parseProxyBlockResponse({ result: { number: '0x10', hash: HASH_A } })).toBeNull();
    expect(parseProxyBlockResponse(null)).toBeNull();
    expect(parseProxyBlockResponse('garbage')).toBeNull();
  });
});

describe('assessHeadMatch', () => {
  it('flags unreachable explorers without a verdict', () => {
    expect(
      assessHeadMatch({ explorerReachable: false, explorerBlock: null, referenceBlock: block(100) }).status
    ).toBe('unreachable');
  });

  it('reports unknown when the reference RPC gave no block', () => {
    expect(
      assessHeadMatch({ explorerReachable: true, explorerBlock: block(100), referenceBlock: null }).status
    ).toBe('unknown');
  });

  it('reports unknown when the explorer has not indexed the height', () => {
    expect(
      assessHeadMatch({ explorerReachable: true, explorerBlock: null, referenceBlock: block(100) }).status
    ).toBe('unknown');
  });

  it('reports match when both sides agree on the hash', () => {
    expect(
      assessHeadMatch({ explorerReachable: true, explorerBlock: block(100), referenceBlock: block(100) }).status
    ).toBe('match');
  });

  it('reports mismatch when the explorer is on a different fork', () => {
    expect(
      assessHeadMatch({
        explorerReachable: true,
        explorerBlock: block(100, HASH_B),
        referenceBlock: block(100, HASH_A),
      }).status
    ).toBe('mismatch');
  });
});

describe('buildAuditSample', () => {
  it('returns deterministic, sorted, in-window, unique heights', () => {
    const args = { windowFrom: 1000, windowTo: 1999, sampleSize: 25, seed: 'cycle:xdcscan' };
    const first = buildAuditSample(args);
    const second = buildAuditSample(args);
    expect(first).toEqual(second);
    expect(first).toHaveLength(25);
    expect(new Set(first).size).toBe(25);
    expect([...first].sort((a, b) => a - b)).toEqual(first);
    for (const h of first) {
      expect(h).toBeGreaterThanOrEqual(1000);
      expect(h).toBeLessThanOrEqual(1999);
    }
  });

  it('caps the sample at the window size', () => {
    const heights = buildAuditSample({ windowFrom: 5, windowTo: 9, sampleSize: 50, seed: 's' });
    expect(heights).toEqual([5, 6, 7, 8, 9]);
  });

  it('returns an empty sample for an inverted window or non-positive size', () => {
    expect(buildAuditSample({ windowFrom: 10, windowTo: 9, sampleSize: 5, seed: 's' })).toEqual([]);
    expect(buildAuditSample({ windowFrom: 0, windowTo: 9, sampleSize: 0, seed: 's' })).toEqual([]);
  });
});

describe('assessAudit', () => {
  it('skips when no evidence could be collected', () => {
    expect(assessAudit([])).toEqual({ status: 'skipped', mismatches: 0 });
  });

  it('passes when every sampled hash matches', () => {
    const comparisons = [
      { height: 1, explorerHash: HASH_A, referenceHash: HASH_A },
      { height: 2, explorerHash: HASH_B, referenceHash: HASH_B },
    ];
    expect(assessAudit(comparisons)).toEqual({ status: 'pass', mismatches: 0 });
  });

  it('fails on differing hashes and counts every offender', () => {
    const comparisons = [
      { height: 1, explorerHash: HASH_A, referenceHash: HASH_A },
      { height: 2, explorerHash: HASH_B, referenceHash: HASH_A },
      { height: 3, explorerHash: HASH_A, referenceHash: HASH_B },
    ];
    expect(assessAudit(comparisons)).toEqual({ status: 'fail', mismatches: 2 });
  });

  it('counts blocks missing from the explorer as mismatches', () => {
    const comparisons = [{ height: 7, explorerHash: null, referenceHash: HASH_A }];
    expect(assessAudit(comparisons)).toEqual({ status: 'fail', mismatches: 1 });
  });
});

describe('getIntegrityConfig', () => {
  it('uses defaults when env is unset', () => {
    const config = getIntegrityConfig({});
    expect(config.confirmations).toBe(DEFAULT_CONFIRMATIONS);
    expect(config.sampleSize).toBe(DEFAULT_SAMPLE_SIZE);
    expect(config.windowBlocks).toBe(DEFAULT_WINDOW_BLOCKS);
  });

  it('honours env overrides and rejects invalid values', () => {
    expect(
      getIntegrityConfig({
        EXPLORER_HEAD_CONFIRMATIONS: '20',
        EXPLORER_INTEGRITY_SAMPLE_SIZE: '16',
        EXPLORER_INTEGRITY_WINDOW_BLOCKS: '500',
      })
    ).toMatchObject({ confirmations: 20, sampleSize: 16, windowBlocks: 500 });
    expect(
      getIntegrityConfig({
        EXPLORER_HEAD_CONFIRMATIONS: 'nope',
        EXPLORER_INTEGRITY_SAMPLE_SIZE: '-3',
        EXPLORER_INTEGRITY_WINDOW_BLOCKS: '0',
      })
    ).toMatchObject({
      confirmations: DEFAULT_CONFIRMATIONS,
      sampleSize: DEFAULT_SAMPLE_SIZE,
      windowBlocks: DEFAULT_WINDOW_BLOCKS,
    });
  });

  it('honours a reference RPC override', () => {
    expect(
      getIntegrityConfig({ EXPLORER_REFERENCE_RPC_URL: 'https://rpc.example' }).referenceRpcUrl
    ).toBe('https://rpc.example');
  });
});
