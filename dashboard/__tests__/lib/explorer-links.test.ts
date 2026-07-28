import { describe, it, expect } from 'vitest';
import { classifyChainEntity, explorerLinksFor } from '@/lib/explorer-links';
import { listChains } from '@/lib/chains';

/**
 * #794 / ADR-007 — block and transaction lookup resolves to explorer deep-links
 * rather than a local index. See lib/explorer-links.ts for why: the chain
 * indexer covers only chains 50/51 on a rolling window, which are exactly the
 * two chains that have explorers, so an index answers less for more cost.
 *
 * The property that matters most here is that a link is never fabricated — a
 * broken explorer URL is worse than no link, because the user cannot tell the
 * difference until they follow it.
 */
describe('classifyChainEntity', () => {
  it('recognises a 32-byte hash', () => {
    expect(classifyChainEntity('0x' + 'a'.repeat(64))).toBe('hash');
  });

  it('recognises both 0x and xdc address forms', () => {
    expect(classifyChainEntity('0x' + 'b'.repeat(40))).toBe('address');
    expect(classifyChainEntity('xdc' + 'b'.repeat(40))).toBe('address');
  });

  it('recognises a bare block number', () => {
    expect(classifyChainEntity('64994844')).toBe('blockNumber');
  });

  it('rejects things that merely look numeric or hex-ish', () => {
    // A node name, a partial hash, an over-long digit string, empty input.
    expect(classifyChainEntity('xdclabs-v12-node1')).toBeNull();
    expect(classifyChainEntity('0xdeadbeef')).toBeNull();
    expect(classifyChainEntity('9'.repeat(13))).toBeNull();
    expect(classifyChainEntity('')).toBeNull();
    expect(classifyChainEntity('   ')).toBeNull();
  });
});

describe('explorerLinksFor', () => {
  it('returns nothing for a term that is not a chain entity', () => {
    expect(explorerLinksFor('some-node-name')).toEqual([]);
  });

  it('offers both tx and block URLs for a hash, since shape cannot distinguish them', () => {
    const links = explorerLinksFor('0x' + 'c'.repeat(64));
    expect(links.length).toBeGreaterThan(0);
    const kinds = new Set(links.map((l) => l.kind));
    expect(kinds.has('transaction')).toBe(true);
    expect(kinds.has('block')).toBe(true);
  });

  it('never emits a link for a chain with no known explorer', () => {
    const withExplorer = new Set(
      listChains().filter((c) => c.explorerBaseUrl).map((c) => c.chainId)
    );
    for (const link of explorerLinksFor('12345')) {
      expect(
        withExplorer.has(link.chainId),
        `chain ${link.chainId} has no explorerBaseUrl — a fabricated URL is worse than none`
      ).toBe(true);
    }
  });

  it('produces absolute, well-formed URLs with no double slashes in the path', () => {
    for (const link of explorerLinksFor('0x' + 'd'.repeat(64))) {
      expect(link.url).toMatch(/^https?:\/\//);
      expect(link.url.slice('https://'.length)).not.toContain('//');
    }
  });

  it('normalises xdc-prefixed addresses to 0x for the explorer path', () => {
    const links = explorerLinksFor('xdc' + 'e'.repeat(40));
    expect(links.length).toBeGreaterThan(0);
    for (const l of links) {
      expect(l.url).toContain('/address/0x' + 'e'.repeat(40));
      expect(l.url).not.toContain('/address/xdc');
    }
  });

  it('honours an explicit chain filter', () => {
    const links = explorerLinksFor('12345', [50]);
    expect(links.every((l) => l.chainId === 50)).toBe(true);
  });

  it('returns nothing when the filtered chain has no explorer', () => {
    // 5151 is a private chain with no public explorer.
    expect(explorerLinksFor('12345', [5151])).toEqual([]);
  });
});
