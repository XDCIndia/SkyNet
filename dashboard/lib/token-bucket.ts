/**
 * Minimal per-connection token bucket (#550).
 *
 * Used by the standalone ethstats ingest server to bound per-connection
 * message rates: without it, one authed connection can drive unbounded
 * concurrent DB writes against a pool of `max: 5`, starving the whole fleet.
 */
export class TokenBucket {
  private tokens: number;
  private lastRefill: number;

  constructor(
    private readonly ratePerSec: number,
    private readonly burst: number
  ) {
    this.tokens = burst;
    this.lastRefill = Date.now();
  }

  /** Attempt to consume one token. Returns true when the message may proceed. */
  tryConsume(now: number = Date.now()): boolean {
    const elapsedSec = Math.max(0, (now - this.lastRefill) / 1000);
    this.tokens = Math.min(this.burst, this.tokens + elapsedSec * this.ratePerSec);
    this.lastRefill = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}
