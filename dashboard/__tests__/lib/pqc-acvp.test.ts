import { describe, expect, it } from 'vitest';
import { runAcvp, runSet, type AcvpCase } from '@/lib/pqc-acvp';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import vectors from '@/lib/pqc-acvp-vectors.json';

describe('NIST ACVP runner', () => {
  const r = runAcvp();
  it('passes every vendored official case and rejects every tampered input', () => {
    expect(r.sets.map((s) => [s.scheme, s.total])).toEqual([['ML-DSA-65', 15], ['SLH-DSA-SHA2-128s', 6]]);
    expect(r.passed).toBe(21);
    expect(r.tamperedTotal).toBe(10);
    expect(r.tamperedRejected).toBe(10);
    expect(r.ok).toBe(true);
    expect(r.commit).toMatch(/^[0-9a-f]{40}$/);
  });
  it('reports a failure instead of hiding it when an expectation is wrong', () => {
    const cases = (vectors as any)['ML-DSA-65'] as AcvpCase[];
    const bad = runSet('ML-DSA-65', 'FIPS 204', ml_dsa65.verify as any, [{ ...cases[0]!, expected: !cases[0]!.expected }]);
    expect(bad.passed).toBe(0);
    expect(bad.failures).toEqual([cases[0]!.tcId]);
  }, 20000);
}, 60000);
