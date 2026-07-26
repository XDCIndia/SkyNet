import { describe, it, expect } from 'vitest';
import {
  buildSigningGrid,
  classifyCell,
  type SigningBlock,
} from '@/lib/signing-grid';

// Valid-format masternode addresses used across the fixtures
const MN_A = '0x' + 'aa'.repeat(20);
const MN_B = '0x' + 'bb'.repeat(20);
const MN_C = '0x' + 'cc'.repeat(20);

function block(
  blockNumber: number,
  producer: string | null,
  expectedProducer: string | null,
  gapDetected = false,
): SigningBlock {
  return { blockNumber, producer, expectedProducer, gapDetected, observedAt: null };
}

describe('classifyCell', () => {
  it('marks the actual producer as sealed', () => {
    expect(classifyCell(block(10, MN_A, MN_A), MN_A)).toBe('sealed');
  });

  it('marks the expected producer as missed when a gap was detected', () => {
    expect(classifyCell(block(10, MN_B, MN_A, true), MN_A)).toBe('missed');
  });

  it('marks the expected producer as missed when another producer sealed the block', () => {
    // producer !== expectedProducer implies a missed turn even without the flag
    expect(classifyCell(block(10, MN_B, MN_A, false), MN_A)).toBe('missed');
  });

  it('marks the expected producer as missed when no producer was recorded', () => {
    expect(classifyCell(block(10, null, MN_A, true), MN_A)).toBe('missed');
  });

  it('marks uninvolved masternodes as idle', () => {
    expect(classifyCell(block(10, MN_A, MN_A), MN_C)).toBe('idle');
  });

  it('prefers sealed over missed when the expected producer did seal', () => {
    // Defensive: contradictory gap flag on a correctly sealed block.
    expect(classifyCell(block(10, MN_A, MN_A, true), MN_A)).toBe('sealed');
  });
});

describe('buildSigningGrid', () => {
  it('builds a per-masternode matrix aligned with ascending blocks', () => {
    const grid = buildSigningGrid([
      block(12, MN_C, MN_C),
      block(10, MN_A, MN_A),
      block(11, MN_B, MN_A, true), // A missed, B covered
    ]);

    expect(grid.status).toBe('ok');
    expect(grid.blocks.map((b) => b.blockNumber)).toEqual([10, 11, 12]);

    const rowA = grid.masternodes.find((m) => m.address === MN_A)!;
    expect(rowA.cells).toEqual(['sealed', 'missed', 'idle']);
    expect(rowA.sealedCount).toBe(1);
    expect(rowA.missedCount).toBe(1);
    expect(rowA.signRate).toBe(50);
    expect(rowA.xdcAddress).toBe('xdc' + MN_A.slice(2));

    const rowB = grid.masternodes.find((m) => m.address === MN_B)!;
    expect(rowB.cells).toEqual(['idle', 'sealed', 'idle']);
    expect(rowB.signRate).toBe(100);

    const rowC = grid.masternodes.find((m) => m.address === MN_C)!;
    expect(rowC.cells).toEqual(['idle', 'idle', 'sealed']);

    expect(grid.summary).toEqual({
      blockCount: 3,
      masternodeCount: 3,
      sealedSlots: 3,
      missedSlots: 1,
    });
  });

  it('sorts masternodes by missed count desc, then address', () => {
    const grid = buildSigningGrid([
      block(10, MN_B, MN_A, true),
      block(11, MN_B, MN_C, true),
      block(12, MN_B, MN_B),
    ]);
    expect(grid.masternodes.map((m) => m.address)).toEqual([MN_A, MN_C, MN_B]);
  });

  it('deduplicates blocks and merges gap flags across observations', () => {
    const grid = buildSigningGrid([
      block(10, MN_B, MN_A, false),
      block(10, MN_B, MN_A, true), // second node reports the gap
    ]);
    expect(grid.blocks).toHaveLength(1);
    expect(grid.blocks[0]!.gapDetected).toBe(true);
    const rowA = grid.masternodes.find((m) => m.address === MN_A)!;
    expect(rowA.cells).toEqual(['missed']);
  });

  it('returns no_data for an empty window', () => {
    const grid = buildSigningGrid([]);
    expect(grid.status).toBe('no_data');
    expect(grid.blocks).toEqual([]);
    expect(grid.masternodes).toEqual([]);
    expect(grid.summary.blockCount).toBe(0);
  });

  it('ignores non-finite block numbers', () => {
    const grid = buildSigningGrid([block(NaN, MN_A, MN_A), block(10, MN_A, MN_A)]);
    expect(grid.blocks.map((b) => b.blockNumber)).toEqual([10]);
  });

  it('computes a 100% sign rate for a node that sealed all its assigned slots', () => {
    const grid = buildSigningGrid([block(10, MN_A, MN_A)]);
    const rowA = grid.masternodes.find((m) => m.address === MN_A)!;
    expect(rowA.signRate).toBe(100);
  });

  it('computes a 0% sign rate for a node that missed all its assigned slots', () => {
    const grid = buildSigningGrid([block(10, MN_B, MN_A, true)]);
    const rowA = grid.masternodes.find((m) => m.address === MN_A)!;
    expect(rowA.signRate).toBe(0);
  });
});
