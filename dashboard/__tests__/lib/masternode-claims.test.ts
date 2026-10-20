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

import { secp256k1 } from '@noble/curves/secp256k1';
import { addressFromPublicKey, personalMessageHash } from '@/lib/secp256k1-recover';
import {
  buildClaimMessage,
  CLAIM_TTL_MS,
  createClaimChallenge,
  getClaim,
  verifyClaim,
} from '@/lib/masternode-claims';

/** Test-only signer: low-s EIP-191 signature, v = 27/28. */
function sign(message: string, d: bigint): string {
  const sig = secp256k1.sign(personalMessageHash(message), d.toString(16).padStart(64, '0'), { lowS: true });
  return `0x${sig.toCompactHex()}${(27 + sig.recovery).toString(16)}`;
}
const addrOf = (d: bigint) =>
  addressFromPublicKey(secp256k1.getPublicKey(d.toString(16).padStart(64, '0'), false));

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
