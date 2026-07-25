import { describe, it, expect } from 'vitest';
import { TokenBucket } from '@/lib/token-bucket';

// #550: per-connection message rate limiting for ethstats ingest.

describe('TokenBucket (#550)', () => {
  it('allows up to the burst immediately, then refuses', () => {
    const b = new TokenBucket(10, 5);
    const t0 = 1_000_000;
    for (let i = 0; i < 5; i++) expect(b.tryConsume(t0)).toBe(true);
    expect(b.tryConsume(t0)).toBe(false);
  });

  it('refills at the configured rate', () => {
    const b = new TokenBucket(10, 5);
    const t0 = 1_000_000;
    for (let i = 0; i < 5; i++) b.tryConsume(t0);
    expect(b.tryConsume(t0)).toBe(false);
    // 100 ms later → 1 token at 10/s
    expect(b.tryConsume(t0 + 100)).toBe(true);
    expect(b.tryConsume(t0 + 100)).toBe(false);
  });

  it('never accumulates beyond the burst', () => {
    const b = new TokenBucket(10, 5);
    const t0 = 1_000_000;
    b.tryConsume(t0);
    // 10 s idle → capped at burst (5), not 105
    for (let i = 0; i < 5; i++) expect(b.tryConsume(t0 + 10_000)).toBe(true);
    expect(b.tryConsume(t0 + 10_000)).toBe(false);
  });

  it('sustains the configured rate over time', () => {
    const b = new TokenBucket(10, 30);
    const t0 = 1_000_000;
    let allowed = 0;
    // simulate 100 msg/s offered for 10 s
    for (let ms = 0; ms < 10_000; ms += 10) {
      if (b.tryConsume(t0 + ms)) allowed++;
    }
    // burst 30 + 10/s × 10s = 130 ± a couple
    expect(allowed).toBeGreaterThanOrEqual(128);
    expect(allowed).toBeLessThanOrEqual(132);
  });
});
