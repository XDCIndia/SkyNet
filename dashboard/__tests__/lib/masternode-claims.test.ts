import { describe, it, expect, vi, beforeEach } from 'vitest';

type Row = { nonce: string; address: string; expires_at: string; used_at: string | null };
const challenges = new Map<string, Row>();
const claims = new Map<string, any>();

vi.mock('@/lib/db', () => ({
  queryOne: vi.fn(async (sql: string, p: any[]) => {
    if (sql.includes('INSERT INTO skynet.masternode_claim_challenges')) {
      challenges.set(p[0], { nonce: p[0], address: p[1], expires_at: p[3], used_at: null });
      return null;
    }
    if (sql.includes('FROM skynet.masternode_claim_challenges')) return challenges.get(p[0]) ?? null;
    if (sql.includes('UPDATE skynet.masternode_claim_challenges')) {
      const r = challenges.get(p[0]);
      if (!r || r.used_at || new Date(r.expires_at) <= new Date(p[1])) return null;
      r.used_at = 'now';
      return { nonce: r.nonce };
    }
    if (sql.includes('INSERT INTO skynet.masternode_claims')) {
      claims.set(p[0], { address: p[0], signer: p[2], verified_at: new Date().toISOString() });
      return { verified_at: new Date().toISOString() };
    }
    if (sql.includes('FROM skynet.masternode_claims')) return claims.get(p[0]) ?? null;
    throw new Error('unexpected sql ' + sql);
  }),
}));

let ownerOnChain: string | Error = '0x0';
vi.mock('@/lib/masternode', () => ({
  fetchCandidateOwner: vi.fn(async () => {
    if (ownerOnChain instanceof Error) throw ownerOnChain;
    return ownerOnChain;
  }),
}));
vi.mock('@/lib/rpc', () => ({ getRpcUrl: () => 'http://rpc.invalid' }));

import {
  addressFromPoint,
  G,
  mul,
  modInv,
  N,
  personalMessageHash,
  recoverPersonalSigner,
} from '@/lib/secp256k1-recover';
import {
  buildClaimMessage,
  CLAIM_TTL_MS,
  createClaimChallenge,
  getClaim,
  verifyClaim,
} from '@/lib/masternode-claims';

/** Test-only signer (fixed nonce k: deterministic, never used outside tests). */
function sign(message: string, d: bigint): string {
  const z = personalMessageHash(message);
  const k = 0x1234567890abcdef1234567890abcdefn;
  const R = mul(k, G)!;
  const r = R.x % N;
  let s = (modInv(k, N) * (z + r * d)) % N;
  let v = Number(R.y & 1n);
  if (s > N / 2n) {
    s = N - s;
    v ^= 1;
  }
  const h = (n: bigint) => n.toString(16).padStart(64, '0');
  return `0x${h(r)}${h(s)}${(27 + v).toString(16)}`;
}
const addrOf = (d: bigint) => addressFromPoint(mul(d, G)!);

const COINBASE_KEY = 1n;
const OWNER_KEY = 3n;
const OTHER_KEY = 2n;
const COINBASE = addrOf(COINBASE_KEY);
const OWNER = addrOf(OWNER_KEY);

beforeEach(() => {
  challenges.clear();
  claims.clear();
  ownerOnChain = OWNER; // fetchCandidateOwner returns '0x' + last 40 hex chars
});

describe('secp256k1 recovery (#1157)', () => {
  it('derives the well-known address for private key 1', () => {
    expect(COINBASE).toBe('0x7e5f4552091a69125d5dfcb7b8c2659029395bdf');
  });
  it('recovers the signer of a personal_sign signature (v 27/28 and 0/1)', () => {
    const sig = sign('hello', OWNER_KEY);
    expect(recoverPersonalSigner('hello', sig)).toBe(OWNER);
    const v01 = sig.slice(0, 130) + (parseInt(sig.slice(130), 16) - 27).toString(16).padStart(2, '0');
    expect(recoverPersonalSigner('hello', v01)).toBe(OWNER);
  });
  it('recovers a different address for a different message and null for garbage', () => {
    const sig = sign('hello', OWNER_KEY);
    expect(recoverPersonalSigner('hello!', sig)).not.toBe(OWNER);
    expect(recoverPersonalSigner('hello', '0x1234')).toBeNull();
    expect(recoverPersonalSigner('hello', '0x' + '00'.repeat(65))).toBeNull();
  });
});

describe('masternode claims (#1157)', () => {
  async function challenge(now = new Date()) {
    const c = await createClaimChallenge(COINBASE, 'op-1', now);
    const msg = buildClaimMessage(COINBASE, c.nonce, new Date(c.expiresAt));
    expect(c.message).toBe(msg);
    return c;
  }

  it('issues a nonce that expires in ten minutes', async () => {
    const now = new Date('2026-01-01T00:00:00Z');
    const c = await challenge(now);
    expect(c.nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(new Date(c.expiresAt).getTime() - now.getTime()).toBe(CLAIM_TTL_MS);
    expect(c.message.startsWith(`skynet-claim:${c.nonce}`)).toBe(true);
  });

  it('accepts a signature from the on-chain owner and stores the claim', async () => {
    const c = await challenge();
    const res = await verifyClaim(COINBASE, c.nonce, sign(c.message, OWNER_KEY), 'op-1');
    expect(res.ok).toBe(true);
    expect((await getClaim(COINBASE))?.signer).toBe(OWNER);
  });

  it('accepts a signature from the coinbase key itself', async () => {
    const c = await challenge();
    const res = await verifyClaim(COINBASE, c.nonce, sign(c.message, COINBASE_KEY), null);
    expect(res.ok).toBe(true);
  });

  it('rejects a wrong signer and stores nothing', async () => {
    const c = await challenge();
    const res = await verifyClaim(COINBASE, c.nonce, sign(c.message, OTHER_KEY), null);
    expect(res).toMatchObject({ ok: false, status: 403 });
    expect(await getClaim(COINBASE)).toBeNull();
  });

  it('rejects an expired nonce', async () => {
    const c = await challenge(new Date(Date.now() - CLAIM_TTL_MS - 1000));
    const res = await verifyClaim(COINBASE, c.nonce, sign(c.message, OWNER_KEY), null);
    expect(res).toMatchObject({ ok: false, status: 410 });
  });

  it('rejects a replayed nonce', async () => {
    const c = await challenge();
    const sig = sign(c.message, OWNER_KEY);
    expect((await verifyClaim(COINBASE, c.nonce, sig, null)).ok).toBe(true);
    expect(await verifyClaim(COINBASE, c.nonce, sig, null)).toMatchObject({ ok: false, status: 409 });
  });

  it('rejects an unknown nonce and a nonce issued for another address', async () => {
    const c = await challenge();
    expect(await verifyClaim(COINBASE, 'deadbeef', sign(c.message, OWNER_KEY), null)).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(await verifyClaim(OWNER, c.nonce, sign(c.message, OWNER_KEY), null)).toMatchObject({
      ok: false,
      status: 400,
    });
  });

  it('never trusts an unreadable owner: only the coinbase key passes', async () => {
    ownerOnChain = new Error('rpc down');
    const c = await challenge();
    expect(await verifyClaim(COINBASE, c.nonce, sign(c.message, OWNER_KEY), null)).toMatchObject({
      ok: false,
      status: 403,
    });
  });
});
