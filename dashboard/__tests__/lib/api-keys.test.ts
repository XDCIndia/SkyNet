import { describe, it, expect } from 'vitest';
import crypto from 'crypto';
import { hashApiKey } from '@/lib/api-keys';

// #975: hashApiKey is the single implementation every verification path
// (lib/auth.ts, lib/ethstats-auth.ts, ws-server.ts) and every future mint
// path must hash through, so it always matches a row hashed by SQL
// (migrations 121/226: `encode(digest(key, 'sha256'), 'hex')`).
describe('hashApiKey (#975)', () => {
  it('produces a lowercase hex SHA-256 digest matching the SQL backfill algorithm', () => {
    const key = 'xdc_deadbeefcafef00d';
    const expected = crypto.createHash('sha256').update(key, 'utf8').digest('hex');
    expect(hashApiKey(key)).toBe(expected);
    expect(hashApiKey(key)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is deterministic for the same input', () => {
    expect(hashApiKey('same-key')).toBe(hashApiKey('same-key'));
  });

  it('produces different digests for different inputs', () => {
    expect(hashApiKey('key-a')).not.toBe(hashApiKey('key-b'));
  });

  it('never throws for a string input, including the empty string', () => {
    expect(() => hashApiKey('')).not.toThrow();
    expect(hashApiKey('')).toMatch(/^[0-9a-f]{64}$/);
  });
});
