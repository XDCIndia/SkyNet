import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const poolQuery = vi.fn();
vi.mock('@/lib/db', () => ({ getPool: () => ({ query: poolQuery }) }));
vi.mock('@/lib/auth', () => ({
  authenticateRequest: vi.fn(async () => ({ valid: true, nodeId: 'node-1', permissions: ['metrics'] })),
  hasPermission: (a: any, p: string) => a.permissions?.includes(p),
  unauthorizedResponse: (m: string) => new Response(JSON.stringify({ error: m }), { status: 401 }),
  forbiddenResponse: (m: string) => new Response(JSON.stringify({ error: m }), { status: 403 }),
}));
vi.mock('@/lib/rate-limiter', () => ({
  getClientIP: (r: Request) => r.headers.get('x-real-ip') ?? 'unknown',
  UNKNOWN_CLIENT_IP: 'unknown',
  UNTRUSTED_CLIENT_IP: 'untrusted',
}));

import {
  matchDenylist, loadDenylist, resetDenylistCache, chainPatternMatches, type DenylistEntry,
} from '@/lib/ingest/denylist';
import {
  authenticateIngest, signIngestRequest, verifySignature, resetSigningCache,
} from '@/lib/ingest/request-guard';
import { resolveHelloAuth } from '@/lib/ethstats-auth';
import { checkAndRecordRegistration, registrationLimits } from '@/lib/registration-quota';

const E = (kind: any, value: string, extra: Partial<DenylistEntry> = {}): DenylistEntry => ({ id: value, kind, value, ...extra });

describe('matchDenylist (#1141)', () => {
  const entries = [E('ip', '1.2.3.4'), E('cidr', '203.0.113.0/24'), E('node_id', 'bad-node'), E('chain_pattern', 'evil-*')];
  it('matches ip, cidr, node id, chain pattern', () => {
    expect(matchDenylist(entries, { ip: '1.2.3.4' })?.kind).toBe('ip');
    expect(matchDenylist(entries, { ip: '::ffff:1.2.3.4' })?.kind).toBe('ip');
    expect(matchDenylist(entries, { ip: '203.0.113.77' })?.kind).toBe('cidr');
    expect(matchDenylist(entries, { nodeId: 'bad-node' })?.kind).toBe('node_id');
    expect(matchDenylist(entries, { chain: 'EVIL-net' })?.kind).toBe('chain_pattern');
  });
  it('does not match unrelated probes', () => {
    expect(matchDenylist(entries, { ip: '203.0.114.1', nodeId: 'ok', chain: 50 })).toBeNull();
  });
  it('ignores expired entries', () => {
    const past = new Date(Date.now() - 1000).toISOString();
    expect(matchDenylist([E('ip', '1.2.3.4', { expires_at: past })], { ip: '1.2.3.4' })).toBeNull();
  });
  it('malformed entries never match or throw', () => {
    expect(matchDenylist([E('cidr', 'garbage'), E('ip', 'nope')], { ip: '1.2.3.4' })).toBeNull();
  });
  it('chain glob is anchored and escapes regex chars', () => {
    expect(chainPatternMatches('a.b', 'axb')).toBe(false);
    expect(chainPatternMatches('xdc*', 'xdc-apothem')).toBe(true);
  });
  it('fails open when the table is unreachable', async () => {
    resetDenylistCache();
    const db = { query: vi.fn().mockRejectedValue(new Error('down')) };
    expect(await loadDenylist(db)).toEqual([]);
  });
});

describe('ethstats hello denylist (#1141)', () => {
  beforeEach(() => resetDenylistCache());
  it('rejects a denylisted IP before checking secrets', async () => {
    const db = { query: vi.fn(async () => ({ rows: [{ id: 1, kind: 'ip', value: '9.9.9.9' }] })) };
    const d = await resolveHelloAuth(db, { secret: 's', name: 'n', chainId: 50, sharedSecretsRaw: 's', remoteIp: '9.9.9.9' });
    expect(d).toMatchObject({ ok: false, reason: 'denylisted' });
  });
});

describe('verifySignature (#1152)', () => {
  const body = new TextEncoder().encode('{"a":1}');
  const now = 1_700_000_000;
  const sig = signIngestRequest('sek', 'POST', '/api/v1/nodes/heartbeat', String(now), body);
  const base = { method: 'POST', path: '/api/v1/nodes/heartbeat', ts: String(now), sig, body, nowSec: now };
  it('accepts valid (with or without sha256= prefix)', () => {
    expect(verifySignature('sek', base)).toBeNull();
    expect(verifySignature('sek', { ...base, sig: `sha256=${sig}` })).toBeNull();
  });
  it('rejects bad signature, stale timestamp, tampered body, missing headers', () => {
    expect(verifySignature('other', base)).toBe('bad signature');
    expect(verifySignature('sek', { ...base, nowSec: now + 301 })).toBe('timestamp outside replay window');
    expect(verifySignature('sek', { ...base, body: new TextEncoder().encode('{"a":2}') })).toBe('bad signature');
    expect(verifySignature('sek', { ...base, sig: null })).toBe('missing signature headers');
  });
});

describe('authenticateIngest guard (#1141/#1152)', () => {
  const mk = (headers: Record<string, string> = {}, body = '{"a":1}') =>
    new NextRequest('http://x/api/v1/telemetry/prom/write', {
      method: 'POST', body, headers: { authorization: 'Bearer tok', ...headers },
    });
  beforeEach(() => { poolQuery.mockReset(); resetDenylistCache(); resetSigningCache(); });

  it('403 on denylisted IP', async () => {
    poolQuery.mockImplementation(async (sql: string) =>
      sql.includes('ingest_denylist') ? { rows: [{ id: 1, kind: 'ip', value: '5.5.5.5' }] } : { rows: [] });
    const r = await authenticateIngest(mk({ 'x-real-ip': '5.5.5.5' }));
    expect(r.ok).toBe(false);
    expect(!r.ok && r.res.status).toBe(403);
  });

  it('bearer-only key (no secret) passes unsigned', async () => {
    poolQuery.mockResolvedValue({ rows: [] });
    expect((await authenticateIngest(mk())).ok).toBe(true);
  });

  it('key with secret but not flagged: unsigned passes, tampered signed fails, valid signed passes', async () => {
    poolQuery.mockImplementation(async (sql: string) =>
      sql.includes('api_keys') ? { rows: [{ signing_secret: 'sek', require_signature: false }] } : { rows: [] });
    expect((await authenticateIngest(mk())).ok).toBe(true);
    const ts = String(Math.floor(Date.now() / 1000));
    const good = signIngestRequest('sek', 'POST', '/api/v1/telemetry/prom/write', ts, new TextEncoder().encode('{"a":1}'));
    expect((await authenticateIngest(mk({ 'x-skynet-timestamp': ts, 'x-skynet-signature': good }))).ok).toBe(true);
    const bad = await authenticateIngest(mk({ 'x-skynet-timestamp': ts, 'x-skynet-signature': good }, '{"a":2}'));
    expect(!bad.ok && bad.res.status).toBe(401);
  });

  it('require_signature key rejects unsigned', async () => {
    poolQuery.mockImplementation(async (sql: string) =>
      sql.includes('api_keys') ? { rows: [{ signing_secret: 'sek', require_signature: true }] } : { rows: [] });
    const r = await authenticateIngest(mk());
    expect(!r.ok && r.res.status).toBe(401);
  });
});

describe('registration quota (#1173)', () => {
  const limits = { maxPerIp: 2, maxPerEmail: 1, maxPending: 3, requireApproval: false };
  const q = (counts: Record<string, number>) =>
    vi.fn(async (sql: string) => ({
      rows: [{ n: sql.includes('ip = $1') ? counts.ip : sql.includes('email = $1') ? counts.email : counts.pending }],
    }));

  it('defaults keep approval off', () => {
    expect(registrationLimits({} as any)).toMatchObject({ maxPerIp: 20, maxPerEmail: 10, requireApproval: false });
    expect(registrationLimits({ REGISTRATION_REQUIRE_APPROVAL: 'true' } as any).requireApproval).toBe(true);
  });
  it('IP boundary: below passes (and records), at limit refused', async () => {
    const ok = q({ ip: 1, email: 0, pending: 0 });
    expect(await checkAndRecordRegistration(ok, { ip: '1.1.1.1' }, limits)).toBeNull();
    expect(ok.mock.calls.some((c) => String(c[0]).includes('INSERT'))).toBe(true);
    expect(await checkAndRecordRegistration(q({ ip: 2, email: 0, pending: 0 }), { ip: '1.1.1.1' }, limits)).toMatch(/per-IP/);
  });
  it('email boundary', async () => {
    expect(await checkAndRecordRegistration(q({ ip: 0, email: 1, pending: 0 }), { ip: '1.1.1.1', email: 'A@b.c' }, limits)).toMatch(/per-email/);
  });
  it('pending cap only when approval required', async () => {
    const full = q({ ip: 0, email: 0, pending: 3 });
    expect(await checkAndRecordRegistration(full, { ip: '1.1.1.1' }, limits)).toBeNull();
    expect(await checkAndRecordRegistration(full, { ip: '1.1.1.1' }, { ...limits, requireApproval: true })).toMatch(/pending/);
  });
  it('unresolvable IP skips the IP bucket', async () => {
    expect(await checkAndRecordRegistration(q({ ip: 99, email: 0, pending: 0 }), { ip: 'untrusted' }, limits)).toBeNull();
  });
});
