import { describe, it, expect, vi, beforeEach } from 'vitest';

// GET /api/v1/networks: public network list for ENRScout; enodes only for a key with network:bootnodes.
let perms: string[] | null = null;
const rows = vi.hoisted(() => ({ value: [] as unknown[] }));

vi.mock('@/lib/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth')>();
  return {
    ...actual,
    authenticateRequest: vi.fn(async () => (perms ? { valid: true, permissions: perms } : { valid: false, error: 'Invalid API key' })),
  };
});
vi.mock('@/lib/db', () => ({
  query: vi.fn(async () => ({ rows: [] })),
  queryAll: vi.fn(async () => rows.value),
  queryOne: vi.fn(async () => null),
  getPool: vi.fn(),
}));

import { GET } from '@/app/api/v1/networks/route';
import { chainIdFor, isDialableEnode } from '@/lib/networks';

const PUB = 'a'.repeat(128);
const req = (auth?: string) =>
  new Request('http://localhost/api/v1/networks', { headers: auth ? { authorization: auth } : {} }) as never;

beforeEach(() => {
  perms = null;
  rows.value = [
    { network: 'mainnet', chain_id: 50, active_nodes: 3, enodes: [`enode://${PUB}@65.21.27.213:30303`, `enode://${PUB}@127.0.0.1:30303`] },
    { network: 'chain-5051', chain_id: null, active_nodes: 2, enodes: [`enode://${PUB}@10.0.0.5:30303`] },
    { network: 'unknownnet', chain_id: null, active_nodes: 1, enodes: [] },
  ];
});

describe('GET /api/v1/networks', () => {
  it('lists networks publicly without enodes, mapping chain-N names and skipping unmappable ones', async () => {
    const body = await (await GET(req())).json();
    expect(body.success).toBe(true);
    expect(body.networks.map((n: { network: string }) => n.network)).toEqual(['mainnet', 'chain-5051']);
    expect(body.networks[0]).toMatchObject({ network: 'mainnet', chainId: 50, nodeCount: 3 });
    expect(body.networks[1]).toMatchObject({ network: 'chain-5051', chainId: 5051 });
    for (const n of body.networks) expect(n).not.toHaveProperty('bootnodes');
  });

  it('withholds enodes from a registered-node key (no network:bootnodes permission)', async () => {
    perms = ['heartbeat', 'metrics'];
    const body = await (await GET(req('Bearer node-key'))).json();
    for (const n of body.networks) expect(n).not.toHaveProperty('bootnodes');
  });

  it('returns only dialable enodes to a key with network:bootnodes, uncached', async () => {
    perms = ['network:bootnodes'];
    const res = await GET(req('Bearer enrscout-key'));
    const body = await res.json();
    expect(body.networks[0].bootnodes).toEqual([`enode://${PUB}@65.21.27.213:30303`]);
    expect(body.networks[1].bootnodes).toEqual([]);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });
});

describe('helpers', () => {
  it('maps chain ids', () => {
    expect(chainIdFor('chain-20236', null)).toBe(20236);
    expect(chainIdFor('apothem', null)).toBe(51);
    expect(chainIdFor('whatever', 7)).toBe(7);
  });
  it('rejects non-dialable enodes', () => {
    expect(isDialableEnode(`enode://${PUB}@8.8.8.8:30303`)).toBe(true);
    for (const h of ['192.168.1.2', '172.20.0.1', '100.64.0.1', '169.254.1.1', '0.0.0.0', '300.1.1.1'])
      expect(isDialableEnode(`enode://${PUB}@${h}:30303`)).toBe(false);
    expect(isDialableEnode('enode://short@8.8.8.8:30303')).toBe(false);
  });
});
