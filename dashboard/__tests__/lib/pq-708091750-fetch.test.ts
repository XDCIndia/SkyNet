import { afterEach, describe, expect, it, vi } from 'vitest';
import { getPqStatus } from '@/lib/pq-status';

// 708091750 is measured only when its endpoints answer; when they do not, the panel must say why.
describe('getPqStatus 708091750 endpoint failures', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  const stub = (cause: unknown) => {
    vi.stubEnv('PQ_DEVNET2_RPC_URL', 'http://el.invalid');
    vi.stubEnv('PQ_DEVNET2_BEACON_URL', 'http://cl.invalid');
    vi.stubGlobal('fetch', vi.fn(async () => { throw Object.assign(new TypeError('fetch failed'), { cause }); }));
  };

  it('names the network error code instead of a bare "fetch failed", and never the host', async () => {
    stub({ code: 'ENOTFOUND', hostname: 'cl.invalid' });
    const r = await getPqStatus(708091750, new Date('2032-01-01T00:00:00Z'));
    expect(r.chip).toBe('Unknown');
    expect(r.errors).toContain('beacon measurement failed: fetch failed (ENOTFOUND)');
    expect(r.errors).toContain('RPC measurement failed: fetch failed (ENOTFOUND)');
    expect(JSON.stringify(r)).not.toContain('invalid');
    expect(r.rows.find((x) => x.layer === 'block_signature')!.evidence.origin).toContain('(ENOTFOUND)');
  });

  it('keeps the plain message when the error has no cause', async () => {
    stub(undefined);
    const r = await getPqStatus(708091750, new Date('2032-02-01T00:00:00Z'));
    expect(r.errors).toContain('RPC measurement failed: fetch failed');
  });
});
