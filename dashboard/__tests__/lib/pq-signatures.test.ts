import { describe, expect, it } from 'vitest';
import { PQ_SIGNATURE_ROWS, fmtBytes, measuredRow, projectRow, qcBytes } from '@/lib/pq-signatures';

describe('pq-signatures', () => {
  it('covers 5052-5059 once plus the ECDSA baseline', () => {
    expect(PQ_SIGNATURE_ROWS.map((r) => r.id)).toEqual([5052, 5053, 5054, 5055, 5056, 5057, 5058, 5059, null]);
  });
  it('matches the qc-size-decision figures at 108 signers', () => {
    expect(qcBytes(67)).toBe(7336);        // classical
    expect(qcBytes(3377)).toBe(364_816);   // hybrid ML-DSA-65
    expect(qcBytes(7923)).toBe(855_784);   // SLH-DSA-128s votes
  });
  it('projects storage per day and year from 43,200 blocks per day', () => {
    const r = projectRow(PQ_SIGNATURE_ROWS.find((x) => x.id === 5056)!).now;
    expect(r).toEqual({ qc: '364.8 kB', day: '15.8 GB', year: '5.75 TB' });
    expect(projectRow(PQ_SIGNATURE_ROWS.find((x) => x.id === null)!).now.year).toBe('115.7 GB');
  });
  it('scales the measured sample by the measured block time', () => {
    expect(measuredRow(PQ_SIGNATURE_ROWS.find((x) => x.id === 5053)!)!.day).toBe('154.0 MB');
    expect(fmtBytes(999)).toBe('999 B');
  });
});
