/**
 * #1158 hard-fork countdown: ETA maths, offset planning, once-per-offset dedupe,
 * outdated-node listing. All I/O is injected; nothing real is called.
 */

import { describe, it, expect, vi } from 'vitest';
import { computeUpgradeEta, NETWORK_UPGRADES } from '@/lib/network-upgrades';
import {
  findOutdatedNodes,
  parseMinClientVersions,
  parseUpgradeOffsets,
  planCountdown,
  runUpgradeCountdown,
  type CountdownDeps,
} from '@/lib/upgrade-countdown';
import { claimUpgradeAlert } from '@/lib/db/queries/upgrade-alerts';

describe('computeUpgradeEta', () => {
  it('blocks remaining times block time', () => {
    expect(computeUpgradeEta(1000, 2, 1900)).toEqual({ blocksRemaining: 900, etaSeconds: 1800 });
  });
  it('is null when unscheduled, active, or inputs are unusable', () => {
    expect(computeUpgradeEta(1000, 2, null)).toBeNull();
    expect(computeUpgradeEta(1900, 2, 1900)).toBeNull();
    expect(computeUpgradeEta(2000, 2, 1900)).toBeNull();
    expect(computeUpgradeEta(NaN, 2, 1900)).toBeNull();
    expect(computeUpgradeEta(1000, 0, 1900)).toBeNull();
  });
});

describe('offset config', () => {
  it('parses, dedupes and sorts widest first; garbage falls back to 24,1', () => {
    expect(parseUpgradeOffsets('1, 24,24,x')).toEqual([24, 1]);
    expect(parseUpgradeOffsets(undefined)).toEqual([24, 1]);
    expect(parseUpgradeOffsets('0,-3')).toEqual([24, 1]);
  });
  it('planCountdown alerts only the tightest reached offset', () => {
    expect(planCountdown(30 * 3600, [24, 1])).toEqual({ alertOffset: null, silentOffsets: [] });
    expect(planCountdown(23 * 3600, [24, 1])).toEqual({ alertOffset: 24, silentOffsets: [] });
    expect(planCountdown(3000, [24, 1])).toEqual({ alertOffset: 1, silentOffsets: [24] });
  });
});

describe('findOutdatedNodes', () => {
  it('lists nodes below the required build and ignores unparseable ones', () => {
    const required = parseMinClientVersions('xdc=2.9.0');
    const out = findOutdatedNodes(
      [
        { name: 'old', clientType: 'geth', clientVersion: 'XDC/v2.7.1-stable/linux' },
        { name: 'new', clientType: 'geth', clientVersion: 'XDC/v2.9.0-stable/linux' },
        { name: 'junk', clientType: 'geth', clientVersion: 'whatever' },
        { name: 'other', clientType: 'erigon', clientVersion: 'erigon/v1.0.0/linux' },
      ],
      required
    );
    expect(out.map((o) => o.name)).toEqual(['old']);
  });
});

// A fork on chain 51 with a known block, used to drive the job.
const fork = NETWORK_UPGRADES.find((n) => n.chainId === 51)!.upgrades.find((u) => u.name === 'Prague')!;

function deps(head: number | null, overrides: Partial<CountdownDeps> = {}) {
  const claimed = new Set<string>();
  const fire = vi.fn().mockResolvedValue(1);
  const d: CountdownDeps = {
    chainIds: [51],
    offsetsHours: [24, 1],
    avgBlockTimeSeconds: 2,
    required: new Map(),
    head: async () => (head == null ? { measured: false, reason: 'rpc down' } : { measured: true, value: { number: head } }),
    claim: async (c, u, h) => {
      const k = `${c}|${u}|${h}`;
      if (claimed.has(k)) return false;
      claimed.add(k);
      return true;
    },
    release: async (c, u, h) => { claimed.delete(`${c}|${u}|${h}`); },
    nodes: async () => [],
    fire,
    ...overrides,
  };
  return { d, fire, claimed };
}

const blocksFor = (seconds: number) => fork.block! - Math.round(seconds / 2);

describe('runUpgradeCountdown', () => {
  it('sends nothing before the first offset', async () => {
    const { d, fire } = deps(blocksFor(30 * 3600));
    await runUpgradeCountdown(d);
    expect(fire).not.toHaveBeenCalled();
  });

  it('fires T-24h once, then T-1h once; repeats ticks send nothing', async () => {
    const { d, fire } = deps(blocksFor(23 * 3600));
    await runUpgradeCountdown(d);
    await runUpgradeCountdown(d);
    expect(fire).toHaveBeenCalledTimes(1);
    expect(fire.mock.calls[0]![0].fingerprintKey).toContain(':24');

    const later = { ...d, head: async () => ({ measured: true as const, value: { number: blocksFor(1800) } }) };
    await runUpgradeCountdown(later);
    await runUpgradeCountdown(later);
    expect(fire).toHaveBeenCalledTimes(2);
    expect(fire.mock.calls[1]![0].fingerprintKey).toContain(':1');
    expect(fire.mock.calls[1]![0].severity).toBe('critical');
  });

  it('a late start sends only T-1h and marks T-24h as sent', async () => {
    const { d, fire, claimed } = deps(blocksFor(1800));
    await runUpgradeCountdown(d);
    expect(fire).toHaveBeenCalledTimes(1);
    expect([...claimed].some((k) => k.endsWith('|24'))).toBe(true);
    await runUpgradeCountdown(d);
    expect(fire).toHaveBeenCalledTimes(1);
  });

  it('sends nothing after activation and nothing when the head is unmeasured', async () => {
    const after = deps(fork.block! + 10);
    await runUpgradeCountdown(after.d);
    expect(after.fire).not.toHaveBeenCalled();

    const down = deps(null);
    const res = await runUpgradeCountdown(down.d);
    expect(down.fire).not.toHaveBeenCalled();
    expect(res.skipped[0]).toContain('unmeasured');
  });

  it('a failed delivery releases the claim so the next tick retries', async () => {
    const fire = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(1);
    const { d } = deps(blocksFor(23 * 3600), { fire });
    await runUpgradeCountdown(d);
    await runUpgradeCountdown(d);
    expect(fire).toHaveBeenCalledTimes(2);
  });

  it('names outdated nodes in a separate alert', async () => {
    const { d, fire } = deps(blocksFor(23 * 3600), {
      required: parseMinClientVersions('xdc=2.9.0'),
      nodes: async () => [{ name: 'old-node', clientType: 'geth', clientVersion: 'XDC/v2.7.1-stable/linux' }],
    });
    await runUpgradeCountdown(d);
    expect(fire).toHaveBeenCalledTimes(2);
    expect(fire.mock.calls[1]![0].message).toContain('old-node');
    expect(fire.mock.calls[0]![0].message).toContain('1 node(s) run a client below');
  });
});

describe('claimUpgradeAlert', () => {
  it('is true only when the row was inserted', async () => {
    const exec = vi.fn().mockResolvedValueOnce({ rows: [{}] }).mockResolvedValueOnce({ rows: [] });
    expect(await claimUpgradeAlert(exec, 50, 'x', 24)).toBe(true);
    expect(await claimUpgradeAlert(exec, 50, 'x', 24)).toBe(false);
    expect(exec.mock.calls[0]![0]).toContain('ON CONFLICT DO NOTHING');
  });
});
