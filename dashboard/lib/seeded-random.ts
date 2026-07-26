/**
 * Deterministic pseudo-random helpers (#462).
 *
 * `Math.random()` during render breaks SSR/CSR hydration (server and client
 * produce different markup) and re-randomizes on every re-render. Seeding a
 * small PRNG from stable input (e.g. a peer id) keeps the values identical
 * on server, client, and across refreshes.
 */

/** FNV-1a 32-bit hash of a string seed. */
function hashSeed(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Returns a deterministic PRNG (mulberry32) producing values in [0, 1).
 * The same seed always yields the same sequence.
 */
export function seededRandom(seed: string): () => number {
  let state = hashSeed(seed) | 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
