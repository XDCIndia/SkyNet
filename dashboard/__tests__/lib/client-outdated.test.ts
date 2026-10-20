import { describe, it, expect, vi } from 'vitest';

vi.mock('@/lib/db', () => ({ query: vi.fn(), queryAll: vi.fn() }));
vi.mock('@/lib/client-cve-monitor', () => ({ getFleetClientVersions: vi.fn() }));

import { releasesBehind } from '@/lib/client-adoption';
import { evaluateClientOutdated, nodeReleasesBehind } from '@/lib/client-releases';

describe('client_outdated (#1150)', () => {
  it('releasesBehind: minor gap, patch gap, major, unmeasured', () => {
    expect(releasesBehind('v2.5.0', 'v2.7.1')).toBe(2);
    expect(releasesBehind('v2.7.0', 'v2.7.1')).toBe(1);
    expect(releasesBehind('v1.9.0', 'v2.0.0')).toBe(1);
    expect(releasesBehind('v2.7.1', 'v2.7.1')).toBe(0);
    expect(releasesBehind('v3.0.0', 'v2.7.1')).toBe(0);
    expect(releasesBehind('unknown', 'v2.7.1')).toBeNull();
    expect(releasesBehind('v2.7.1', null)).toBeNull();
  });

  it('evaluateClientOutdated honours threshold and skips unmeasured', () => {
    const tags = new Map([['xdc', 'v1.5.0']]);
    const n = (id: string, v: string | null) => ({ node_id: id, node_name: id, client_type: 'xdc', client_version: v });
    const nodes = [n('a', 'XDC/v1.3.0-stable'), n('b', 'XDC/v1.4.9-stable'), n('c', null), n('d', 'garbage')];
    expect(nodeReleasesBehind(nodes[2]!, tags)).toBeNull();
    const ids = (t: number) => evaluateClientOutdated(nodes, tags, t).map((h) => h.node.node_id);
    expect(ids(1)).toEqual(['a', 'b']);
    expect(ids(2)).toEqual(['a']);
    expect(evaluateClientOutdated(nodes, new Map(), 1)).toEqual([]);
  });
});
