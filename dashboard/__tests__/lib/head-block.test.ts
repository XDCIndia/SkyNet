import { describe, it, expect, vi } from 'vitest';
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
      sizeBytes: 2048, builder: 'geth/builder', blockTime: '2026-12-13T18:00:00.000Z', fromBlock: null,
    });
  });

  it('falls back to node coinbase / gas when the block row is missing; rest stays null', () => {
    const h = buildHeadBlock({ coinbase: '0xnode', gas_used: '0', gas_limit: '14100000' });
    expect(h).toEqual({
      proposer: '0xnode', txCount: null, blobCount: null, gasUsed: 0, gasLimit: 14100000,
      sizeBytes: null, builder: null, blockTime: null, fromBlock: null,
    });
  });

  it('all-null row yields all nulls', () => {
    expect(Object.values(buildHeadBlock({})).every((v) => v === null)).toBe(true);
  });
});

describe('indexed-block fallback (head not indexed yet)', () => {
  const base = { block_height: 1000, coinbase: '0xnode', hb_fb_miner: '0xfbminer', hb_fb_blob_count: 0, hb_fb_size_bytes: 8400, hb_fb_extra_data: hex('xone/1.0') };
  it('uses the newest indexed block and records where it came from', () => {
    const h = buildHeadBlock({ ...base, hb_fb_number: 997 });
    expect(h.sizeBytes).toBe(8400);
    expect(h.blobCount).toBe(0);
    expect(h.builder).toBe('xone/1.0');
    expect(h.proposer).toBe('0xfbminer');
    expect(h.fromBlock).toEqual({ number: 997, head: 1000, fields: ['proposer', 'blobs', 'size', 'builder'] });
    const c = headBlockCells({ ...h, txCount: 2 }, Date.now());
    expect(c.size).toEqual({ text: '8.2 KiB', title: 'from block #997 (head #1000 not indexed yet)' });
  });
  it('accepts exactly 64 blocks behind, rejects 65 (falls back to coinbase / dashes)', () => {
    expect(buildHeadBlock({ ...base, hb_fb_number: 936 }).sizeBytes).toBe(8400);
    const far = buildHeadBlock({ ...base, hb_fb_number: 935 });
    expect(far.sizeBytes).toBeNull();
    expect(far.proposer).toBe('0xnode');
    expect(far.fromBlock).toBeNull();
  });
  it('never uses a block newer than the head; exact head data wins and is untagged', () => {
    expect(buildHeadBlock({ ...base, hb_fb_number: 1001 }).sizeBytes).toBeNull();
    const h = buildHeadBlock({ ...base, hb_fb_number: 997, hb_miner: '0xexact', hb_size_bytes: 100, hb_blob_count: 1, hb_extra_data: hex('exact') });
    expect(h).toMatchObject({ proposer: '0xexact', sizeBytes: 100, blobCount: 1, builder: 'exact', fromBlock: null });
  });
});

describe('shouldPersistBlocks gate', () => {
  it('persists configured chains, the QNet range and gateway-confirmed ids, not other chains', async () => {
    const { shouldPersistBlocks } = await import('@/lib/ethstats-ingest');
    const { probeGateway, _resetGatewayProbeCache } = await import('@/lib/chains');
    _resetGatewayProbeCache();
    // gateway serves only 5150; no real network in tests
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
      ok: true, json: async () => (url.endsWith('/5150') ? { result: '0x141e' } : { error: { message: 'unknown chain id' } }),
    })));
    expect(shouldPersistBlocks(5150)).toBe(false); // not probed yet
    await probeGateway(5150);
    expect(shouldPersistBlocks(50)).toBe(true); // registry opt-in
    expect(shouldPersistBlocks(5052)).toBe(true); // QNet
    expect(shouldPersistBlocks(5099)).toBe(true); // unregistered QNet id
    expect(shouldPersistBlocks(20200)).toBe(true); // PQ devnet 20200: TPS + avg propagation
    expect(shouldPersistBlocks(2040)).toBe(false); // memory-only
    expect(shouldPersistBlocks(5150)).toBe(true); // QNet 5150, confirmed by the gateway probe
    expect(shouldPersistBlocks(5200)).toBe(false);
    vi.unstubAllGlobals();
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
