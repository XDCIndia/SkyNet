import { describe, it, expect } from 'vitest';
import { buildHeadBlock } from '@/lib/stats-payload';
import { headBlockCells, decodeExtraData, NOT_REPORTED } from '@/lib/block-view';

const hex = (s: string) => '0x' + Buffer.from(s).toString('hex');

describe('buildHeadBlock fallback order', () => {
  it('prefers block-table values over node-reported ones', () => {
    const h = buildHeadBlock({
      coinbase: '0xnode', gas_used: 1, gas_limit: 2,
      hb_miner: '0xminer', hb_tx_count: 12, hb_blob_count: 3, hb_gas_used: '500', hb_gas_cap: '1000',
      hb_size_bytes: 2048, hb_extra_data: hex('geth/builder'), hb_block_ts: '2026-12-13T18:00:00Z',
    });
    expect(h).toEqual({
      proposer: '0xminer', txCount: 12, blobCount: 3, gasUsed: 500, gasLimit: 1000,
      sizeBytes: 2048, builder: 'geth/builder', blockTime: '2026-12-13T18:00:00.000Z',
    });
  });

  it('falls back to node coinbase / gas when the block row is missing; rest stays null', () => {
    const h = buildHeadBlock({ coinbase: '0xnode', gas_used: '0', gas_limit: '14100000' });
    expect(h).toEqual({
      proposer: '0xnode', txCount: null, blobCount: null, gasUsed: 0, gasLimit: 14100000,
      sizeBytes: null, builder: null, blockTime: null,
    });
  });

  it('all-null row yields all nulls', () => {
    expect(Object.values(buildHeadBlock({})).every((v) => v === null)).toBe(true);
  });
});

describe('shouldPersistBlocks gate', () => {
  it('persists configured chains and every QNet id, not other chains', async () => {
    const { shouldPersistBlocks } = await import('@/lib/ethstats-ingest');
    expect(shouldPersistBlocks(50)).toBe(true); // registry opt-in
    expect(shouldPersistBlocks(5052)).toBe(true); // QNet
    expect(shouldPersistBlocks(5099)).toBe(true); // unregistered QNet id
    expect(shouldPersistBlocks(2040)).toBe(false); // memory-only
    expect(shouldPersistBlocks(5100)).toBe(false);
  });
});

describe('builder decoding', () => {
  it('decodes printable extraData, rejects binary', () => {
    expect(decodeExtraData(hex('Nethermind 1.0'))).toBe('Nethermind 1.0');
    expect(decodeExtraData('0x' + '00ff'.repeat(16))).toBeNull();
  });
});

describe('headBlockCells', () => {
  const now = Date.parse('2026-12-13T18:00:12Z');
  it('formats known values', () => {
    const c = headBlockCells({
      proposer: '0x1234567890abcdef1234567890abcdef12345678', txCount: 12, blobCount: 3, gasUsed: 5_000_000,
      gasLimit: 20_000_000, sizeBytes: 2560, builder: 'geth', blockTime: '2026-12-13T18:00:00Z',
    }, now);
    expect(c.time).toEqual({ text: '12s ago', title: '2026-12-13 18:00:00 UTC' });
    expect(c.txs.text).toBe('12 / 3');
    expect(c.gasUsage.text).toBe('5,000,000 (25.0%)');
    expect(c.gasLimit.text).toBe('20,000,000');
    expect(c.size.text).toBe('2.5 KiB');
    expect(c.proposer.text).toBe('0x123456…5678');
    expect(c.builder.text).toBe('geth');
  });
  it('unknowns render a dash with tooltip; null blobs show a dash', () => {
    const c = headBlockCells(undefined, now);
    for (const cell of Object.values(c)) expect(cell).toEqual({ text: '—', title: NOT_REPORTED });
    const d = headBlockCells({ proposer: null, txCount: 4, blobCount: null, gasUsed: null, gasLimit: 9, sizeBytes: null, builder: null, blockTime: null }, now);
    expect(d.txs.text).toBe('4 / —');
    expect(d.gasUsage.text).toBe('—');
  });
});
