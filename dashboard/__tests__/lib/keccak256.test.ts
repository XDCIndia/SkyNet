import { describe, it, expect } from 'vitest';
import { keccak256Hex, eventTopic0 } from '@/lib/keccak256';

// Known-answer vectors: keccak256 (Ethereum variant, domain 0x01 — NOT SHA3-256).
describe('keccak256Hex', () => {
  it('hashes the empty string to the well-known constant', () => {
    expect(keccak256Hex(new Uint8Array())).toBe(
      'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470'
    );
  });

  it('hashes "abc" correctly', () => {
    expect(keccak256Hex(new TextEncoder().encode('abc'))).toBe(
      '4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45'
    );
  });

  it('handles input longer than the 136-byte rate (multi-block absorb)', () => {
    // 200 bytes forces two sponge blocks.
    const input = new TextEncoder().encode('x'.repeat(200));
    const hex = keccak256Hex(input);
    expect(hex).toMatch(/^[0-9a-f]{64}$/);
    // Pinned so a regression in the padding/absorb path is caught.
    expect(hex).toBe(
      '3c3800defb6a25a70a2737e0716eeb5d270559ad3cad8f6abddac58802d7158e'
    );
  });
});

describe('eventTopic0', () => {
  it('computes the canonical Transfer event topic', () => {
    expect(eventTopic0('Transfer(address,address,uint256)')).toBe(
      '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
    );
  });

  it('computes the canonical Approval event topic', () => {
    expect(eventTopic0('Approval(address,address,uint256)')).toBe(
      '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925'
    );
  });
});
