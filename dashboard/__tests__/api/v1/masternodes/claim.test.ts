import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createMockRequest } from '@/lib/test-utils';

vi.mock('@/lib/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth')>();
  return { ...actual, authenticateRequest: vi.fn() };
});
vi.mock('@/lib/masternode-claims', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/masternode-claims')>();
  return { ...actual, createClaimChallenge: vi.fn(), verifyClaim: vi.fn(), getClaim: vi.fn() };
});
vi.mock('@/lib/masternode-identity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/masternode-identity')>();
  return { ...actual, upsertIdentity: vi.fn() };
});

import { authenticateRequest } from '@/lib/auth';
import { createClaimChallenge, getClaim, verifyClaim } from '@/lib/masternode-claims';
import { upsertIdentity } from '@/lib/masternode-identity';
import { POST, PUT } from '@/app/api/v1/masternodes/[address]/claim/route';
import { POST as IDENTITY_POST } from '@/app/api/v1/masternodes/[address]/identity/route';

const MN = '0x1111111111111111111111111111111111111111';
const ctx = { params: Promise.resolve({ address: MN }) };
const auth = vi.mocked(authenticateRequest);

const req = (method: string, url: string, body?: Record<string, unknown>) =>
  createMockRequest(method, url, { body, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  vi.resetAllMocks();
});

describe('masternode claim route (#1157)', () => {
  it('rejects unauthenticated and non-admin callers', async () => {
    auth.mockResolvedValue({ valid: false, error: 'no' });
    expect((await POST(req('POST', `/x/${MN}/claim`), ctx)).status).toBe(401);
    auth.mockResolvedValue({ valid: true, permissions: ['heartbeat'] });
    expect((await POST(req('POST', `/x/${MN}/claim`), ctx)).status).toBe(403);
    expect((await PUT(req('PUT', `/x/${MN}/claim`, { nonce: 'a', signature: 'b' }), ctx)).status).toBe(403);
    expect(createClaimChallenge).not.toHaveBeenCalled();
  });

  it('issues a challenge for an admin', async () => {
    auth.mockResolvedValue({ valid: true, permissions: ['admin'], nodeId: 'k1' });
    vi.mocked(createClaimChallenge).mockResolvedValue({ nonce: 'n1', message: 'skynet-claim:n1', expiresAt: 'e' });
    const res = await POST(req('POST', `/x/${MN}/claim`), ctx);
    expect(res.status).toBe(200);
    expect((await res.json()).data.nonce).toBe('n1');
  });

  it('PUT validates the body and maps verifier rejections to their status', async () => {
    auth.mockResolvedValue({ valid: true, permissions: ['*'] });
    expect((await PUT(req('PUT', `/x/${MN}/claim`, { nonce: 1 }), ctx)).status).toBe(400);
    vi.mocked(verifyClaim).mockResolvedValue({ ok: false, status: 409, error: 'used' });
    expect((await PUT(req('PUT', `/x/${MN}/claim`, { nonce: 'n', signature: '0x00' }), ctx)).status).toBe(409);
  });
});

describe('identity edit gating (#1157)', () => {
  const body = { moniker: 'Node' };
  it('blocks a non-master admin key without a verified claim', async () => {
    auth.mockResolvedValue({ valid: true, permissions: ['admin'] });
    vi.mocked(getClaim).mockResolvedValue(null);
    const res = await IDENTITY_POST(req('POST', `/x/${MN}/identity`, body), ctx);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('CLAIM_REQUIRED');
    expect(upsertIdentity).not.toHaveBeenCalled();
  });

  it('allows the edit once a claim exists, and master keys always', async () => {
    vi.mocked(upsertIdentity).mockResolvedValue({ address: MN, moniker: 'Node' } as any);
    auth.mockResolvedValue({ valid: true, permissions: ['admin'] });
    vi.mocked(getClaim).mockResolvedValue({ address: MN, signer: MN, operatorId: null, verifiedAt: 't' });
    expect((await IDENTITY_POST(req('POST', `/x/${MN}/identity`, body), ctx)).status).toBe(200);

    vi.mocked(getClaim).mockResolvedValue(null);
    auth.mockResolvedValue({ valid: true, permissions: ['*'] });
    expect((await IDENTITY_POST(req('POST', `/x/${MN}/identity`, body), ctx)).status).toBe(200);
  });
});
