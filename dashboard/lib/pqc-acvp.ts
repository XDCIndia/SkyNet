/**
 * NIST ACVP sigVer runner (#1270). Runs the vendored official vectors (lib/pqc-acvp-vectors.json, with
 * source URL + commit) through @noble/post-quantum, then flips one bit of every valid case and expects rejection.
 * Pure JS verify is slow (~100 ms per ML-DSA case): call it off the request path and use the cached result.
 */
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { slh_dsa_sha2_128s } from '@noble/post-quantum/slh-dsa.js';
import vectors from './pqc-acvp-vectors.json';

export interface AcvpCase { tcId: number; pk: string; signature: string; message: string; context: string; expected: boolean; reason: string }
export interface AcvpSetResult { scheme: string; standard: string; total: number; passed: number; tamperedTotal: number; tamperedRejected: number; failures: number[] }
export interface AcvpResult { source: string; commit: string; sets: AcvpSetResult[]; ran: number; passed: number; tamperedTotal: number; tamperedRejected: number; ok: boolean; ranAt: string }

type Verify = (sig: Uint8Array, msg: Uint8Array, pk: Uint8Array, opts?: { context?: Uint8Array }) => boolean;
const bytes = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
const safe = (v: Verify, c: { sig: Uint8Array; msg: Uint8Array; pk: Uint8Array; ctx: Uint8Array }) => {
  try { return v(c.sig, c.msg, c.pk, { context: c.ctx }); } catch { return false; } // malformed input = rejected
};

export function runSet(scheme: string, standard: string, verify: Verify, cases: AcvpCase[]): AcvpSetResult {
  const r: AcvpSetResult = { scheme, standard, total: cases.length, passed: 0, tamperedTotal: 0, tamperedRejected: 0, failures: [] };
  for (const c of cases) {
    const x = { sig: bytes(c.signature), msg: bytes(c.message), pk: bytes(c.pk), ctx: bytes(c.context) };
    if (safe(verify, x) === c.expected) r.passed++; else r.failures.push(c.tcId);
    if (c.expected) { // tampered input: one bit flipped in the signature, then in the message; both must be rejected
      const sig = x.sig.slice(); sig[Math.floor(sig.length / 2)]! ^= 1;
      const msg = x.msg.slice(); if (msg.length) msg[0]! ^= 1; else msg[0] = 1;
      for (const t of [{ ...x, sig }, { ...x, msg }]) { r.tamperedTotal++; if (!safe(verify, t)) r.tamperedRejected++; }
    }
  }
  return r;
}

export function runAcvp(now = new Date()): AcvpResult {
  const v = vectors as unknown as { source: { repo: string; commit: string } } & Record<string, AcvpCase[]>;
  const sets = [
    runSet('ML-DSA-65', 'FIPS 204', ml_dsa65.verify as Verify, v['ML-DSA-65']!),
    runSet('SLH-DSA-SHA2-128s', 'FIPS 205', slh_dsa_sha2_128s.verify as Verify, v['SLH-DSA-SHA2-128s']!),
  ];
  const sum = (k: 'total' | 'passed' | 'tamperedTotal' | 'tamperedRejected') => sets.reduce((a, s) => a + s[k], 0);
  return {
    source: v.source.repo, commit: v.source.commit, sets, ran: sum('total'), passed: sum('passed'),
    tamperedTotal: sum('tamperedTotal'), tamperedRejected: sum('tamperedRejected'),
    ok: sum('passed') === sum('total') && sum('tamperedRejected') === sum('tamperedTotal'), ranAt: now.toISOString(),
  };
}

let memo: AcvpResult | null = null;
/** Vectors never change between deploys: run once per process. */
export function getAcvp(): AcvpResult { return (memo ??= runAcvp()); }
