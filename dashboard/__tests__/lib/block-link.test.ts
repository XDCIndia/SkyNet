/**
 * Unit tests for lib/block-link.ts — issue #1217.
 */
import { describe, it, expect } from 'vitest';
import { blockLink } from '@/lib/block-link';

describe('blockLink', () => {
  it('returns explorer URL when explorerBaseUrl is set', () => {
    expect(blockLink(50, 12345, 'https://xdcscan.com')).toBe('https://xdcscan.com/block/12345');
  });

  it('strips trailing slash from explorer URL', () => {
    expect(blockLink(50, 1, 'https://xdcscan.com/')).toBe('https://xdcscan.com/block/1');
  });

  it('returns internal stats/block URL when explorerBaseUrl is null', () => {
    expect(blockLink(2030, 106387, null)).toBe('/stats/block?net=2030&n=106387');
  });

  it('net2030 block 106387 → internal page (acceptance check)', () => {
    const url = blockLink(2030, 106387, null);
    expect(url).toBe('/stats/block?net=2030&n=106387');
  });
});
