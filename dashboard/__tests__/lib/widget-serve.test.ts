import { describe, it, expect, vi, beforeEach } from 'vitest';

const authenticateRequest = vi.fn();
vi.mock('@/lib/auth', () => ({
  authenticateRequest: (...a: unknown[]) => authenticateRequest(...a),
  hasPermission: (a: any, p: string) => !!a.permissions?.includes(p) || !!a.permissions?.includes('*'),
}));
const fetchShare = vi.fn();
vi.mock('@/lib/share-links', async (orig) => ({ ...(await orig<any>()), fetchShareLinkByToken: (...a: unknown[]) => fetchShare(...a) }));
vi.mock('@/lib/db', () => ({ query: vi.fn(), queryOne: vi.fn() }));
const mnRow = vi.fn();
const fleetRow = vi.fn();
vi.mock('@/lib/db/queries/widget', () => ({
  fetchMasternodeWidgetRow: (...a: unknown[]) => mnRow(...a),
  fetchFleetWidgetRow: (...a: unknown[]) => fleetRow(...a),
}));
vi.mock('@/lib/rate-limiter', () => ({ checkRateLimit: () => ({ limited: false }), getClientIP: () => '1.2.3.4' }));

import { GET as mnGet } from '@/app/api/v1/widget/masternode/[address]/route';
import { GET as fleetGet } from '@/app/api/v1/widget/fleet/route';
import { _resetMemStoreForTesting } from '@/lib/cache';

const ADDR = '0x' + 'ab'.repeat(20);
const req = (path: string) => ({ nextUrl: new URL(`https://sn.test${path}`), headers: new Headers() }) as any;
const ctx = (address: string) => ({ params: Promise.resolve({ address }) });

describe('widget masternode/fleet (#1167)', () => {
  beforeEach(() => {
    _resetMemStoreForTesting();
    authenticateRequest.mockReset().mockResolvedValue({ valid: true, permissions: ['read'] });
    fetchShare.mockReset();
    mnRow.mockReset().mockResolvedValue({ status: 'MASTERNODE', last_reward_wei: '2000000000000000000', last_reward_epoch: 5, unresolved_alerts: '2' });
    fleetRow.mockReset().mockResolvedValue({ total: '10', online: '9', unresolved_alerts: '1' });
  });

  it('masternode: fixed payload keys + CORS/cache headers; second call is cached', async () => {
    const res = await mnGet(req(`/api/v1/widget/masternode/${ADDR}`), ctx(ADDR));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(['last_reward', 'signing_rate', 'status', 'unresolved_alerts', 'updated_at']);
    expect(body).toMatchObject({ status: 'operational', unresolved_alerts: 2, last_reward: { epoch: 5 } });
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('cache-control')).toContain('max-age=30');
    await mnGet(req(`/api/v1/widget/masternode/${ADDR}`), ctx(ADDR));
    expect(mnRow).toHaveBeenCalledTimes(1);
  });

  it('masternode: signing_rate from latest-epoch sealing slots; null when unmeasured', async () => {
    mnRow.mockResolvedValueOnce({ status: 'MASTERNODE', last_reward_wei: null, last_reward_epoch: null, unresolved_alerts: '0', assigned_slots: 30, missed_slots: 1 });
    expect((await (await mnGet(req(`/api/v1/widget/masternode/${ADDR}`), ctx(ADDR))).json()).signing_rate).toBe(96.67);
    _resetMemStoreForTesting();
    mnRow.mockResolvedValueOnce({ status: 'MASTERNODE', last_reward_wei: null, last_reward_epoch: null, unresolved_alerts: '0', assigned_slots: 0, missed_slots: 0 });
    expect((await (await mnGet(req(`/api/v1/widget/masternode/${ADDR}`), ctx(ADDR))).json()).signing_rate).toBeNull();
    _resetMemStoreForTesting();
    mnRow.mockResolvedValueOnce({ status: 'MASTERNODE', last_reward_wei: null, last_reward_epoch: null, unresolved_alerts: '0', assigned_slots: null, missed_slots: null });
    expect((await (await mnGet(req(`/api/v1/widget/masternode/${ADDR}`), ctx(ADDR))).json()).signing_rate).toBeNull();
  });

  it('401 without key or share token; no detail', async () => {
    authenticateRequest.mockResolvedValue({ valid: false, error: 'bad key detail' });
    const res = await mnGet(req(`/api/v1/widget/masternode/${ADDR}`), ctx(ADDR));
    expect(res.status).toBe(401);
    expect(JSON.stringify(await res.json())).not.toContain('detail');
    expect(mnRow).not.toHaveBeenCalled();
  });

  it('accepts an active share token, rejects a revoked one', async () => {
    authenticateRequest.mockResolvedValue({ valid: false });
    const token = 'A'.repeat(32);
    fetchShare.mockResolvedValue({ revoked_at: null, expires_at: null });
    expect((await fleetGet(req(`/api/v1/widget/fleet?token=${token}`))).status).toBe(200);
    _resetMemStoreForTesting();
    fetchShare.mockResolvedValue({ revoked_at: new Date(), expires_at: null });
    expect((await fleetGet(req(`/api/v1/widget/fleet?token=${token}`))).status).toBe(401);
  });

  it('404 for unknown or malformed address', async () => {
    mnRow.mockResolvedValue(null);
    expect((await mnGet(req(`/api/v1/widget/masternode/${ADDR}`), ctx(ADDR))).status).toBe(404);
    expect((await mnGet(req('/api/v1/widget/masternode/nope'), ctx('nope'))).status).toBe(404);
  });

  it('fleet: status from online ratio, svg format', async () => {
    const res = await fleetGet(req('/api/v1/widget/fleet?format=svg'));
    expect(res.headers.get('content-type')).toContain('image/svg+xml');
    expect(await res.text()).toContain('degraded');
  });
});
