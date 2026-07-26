/**
 * Unit tests for lib/explorer-watchdog.ts (#703)
 *
 * Covers the pure response parsing (Etherscan-style eth_blockNumber shapes),
 * the lag assessment thresholds, and endpoint configuration. Probing,
 * persistence, and alerting are thin wrappers and are not exercised here.
 */

import { describe, it, expect } from 'vitest';
import {
  assessExplorer,
  getExplorerEndpoints,
  getExplorerThresholds,
  parseBlockNumberResponse,
  DEFAULT_XDCSCAN_URL,
  DEFAULT_BLOCKSSCAN_URL,
  DEFAULT_LAG_WARN_BLOCKS,
  DEFAULT_LAG_CRITICAL_BLOCKS,
} from '@/lib/explorer-watchdog';

const THRESHOLDS = {
  lagWarnBlocks: DEFAULT_LAG_WARN_BLOCKS,       // 100
  lagCriticalBlocks: DEFAULT_LAG_CRITICAL_BLOCKS, // 900
};
const TIP = 50_000_000;

function assess(overrides: Partial<Parameters<typeof assessExplorer>[0]> = {}) {
  return assessExplorer({
    reachable: true,
    latestBlock: TIP,
    chainTip: TIP,
    ...THRESHOLDS,
    ...overrides,
  });
}

describe('parseBlockNumberResponse', () => {
  it('parses the JSON-RPC hex result shape', () => {
    expect(parseBlockNumberResponse({ jsonrpc: '2.0', id: 1, result: '0x2faf080' })).toBe(0x2faf080);
  });

  it('parses a plain decimal-string result', () => {
    expect(parseBlockNumberResponse({ status: '1', message: 'OK', result: '50000000' })).toBe(50_000_000);
  });

  it('parses a numeric result', () => {
    expect(parseBlockNumberResponse({ result: 12345 })).toBe(12345);
  });

  it('rejects error payloads and malformed results', () => {
    expect(parseBlockNumberResponse({ status: '0', message: 'NOTOK', result: 'Invalid API Key' })).toBeNull();
    expect(parseBlockNumberResponse({ result: '0xZZ' })).toBeNull();
    expect(parseBlockNumberResponse({ result: null })).toBeNull();
    expect(parseBlockNumberResponse(null)).toBeNull();
    expect(parseBlockNumberResponse('garbage')).toBeNull();
    expect(parseBlockNumberResponse({ result: -1 })).toBeNull();
  });
});

describe('assessExplorer', () => {
  it('flags unreachable explorers without a lag verdict', () => {
    const a = assess({ reachable: false, latestBlock: null });
    expect(a.status).toBe('unreachable');
    expect(a.lagBlocks).toBeNull();
  });

  it('reports ok when the explorer tracks the chain tip', () => {
    const a = assess({ latestBlock: TIP - THRESHOLDS.lagWarnBlocks + 1 });
    expect(a.status).toBe('ok');
    expect(a.lagBlocks).toBe(THRESHOLDS.lagWarnBlocks - 1);
  });

  it('reports lagging past the warn threshold', () => {
    const a = assess({ latestBlock: TIP - 500 });
    expect(a.status).toBe('lagging');
    expect(a.lagBlocks).toBe(500);
  });

  it('reports severely_lagging past the critical threshold', () => {
    const a = assess({ latestBlock: TIP - THRESHOLDS.lagCriticalBlocks });
    expect(a.status).toBe('severely_lagging');
    expect(a.lagBlocks).toBe(THRESHOLDS.lagCriticalBlocks);
  });

  it('treats an explorer ahead of our tip as ok with zero lag', () => {
    const a = assess({ latestBlock: TIP + 25 });
    expect(a.status).toBe('ok');
    expect(a.lagBlocks).toBe(0);
  });

  it('reports unknown when SkyNet has no chain tip to compare against', () => {
    const a = assess({ chainTip: null });
    expect(a.status).toBe('unknown');
    expect(a.lagBlocks).toBeNull();
  });

  it('reports unknown when the probe returned no block height', () => {
    const a = assess({ latestBlock: null });
    expect(a.status).toBe('unknown');
    expect(a.lagBlocks).toBeNull();
  });
});

describe('getExplorerEndpoints', () => {
  it('defaults to xdcscan and blocksscan without API keys', () => {
    expect(getExplorerEndpoints({})).toEqual([
      { name: 'xdcscan', url: DEFAULT_XDCSCAN_URL, apiKey: null },
      { name: 'blocksscan', url: DEFAULT_BLOCKSSCAN_URL, apiKey: null },
    ]);
  });

  it('honours env overrides for URLs and API keys', () => {
    const endpoints = getExplorerEndpoints({
      EXPLORER_XDCSCAN_URL: 'https://scan.example/api',
      EXPLORER_XDCSCAN_API_KEY: 'key-1',
      EXPLORER_BLOCKSSCAN_URL: 'https://scan2.example/api',
      EXPLORER_BLOCKSSCAN_API_KEY: 'key-2',
    });
    expect(endpoints).toEqual([
      { name: 'xdcscan', url: 'https://scan.example/api', apiKey: 'key-1' },
      { name: 'blocksscan', url: 'https://scan2.example/api', apiKey: 'key-2' },
    ]);
  });
});

describe('getExplorerThresholds', () => {
  it('uses defaults when env is unset', () => {
    expect(getExplorerThresholds({})).toEqual(THRESHOLDS);
  });

  it('honours env overrides and rejects invalid values', () => {
    expect(getExplorerThresholds({ EXPLORER_LAG_WARN_BLOCKS: '50', EXPLORER_LAG_CRITICAL_BLOCKS: '1500' }))
      .toEqual({ lagWarnBlocks: 50, lagCriticalBlocks: 1500 });
    expect(getExplorerThresholds({ EXPLORER_LAG_WARN_BLOCKS: 'nope', EXPLORER_LAG_CRITICAL_BLOCKS: '-3' }))
      .toEqual(THRESHOLDS);
  });
});
