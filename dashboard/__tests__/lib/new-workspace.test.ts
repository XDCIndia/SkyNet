import { describe, expect, it } from 'vitest';
import type { StatsNode, StatsNetworkSummary, StatsNodesPayload } from '../../lib/hooks/useWebSocket';
import { findNode, isNewPath, metricText, missingNodeFields, newHref, nodeKey, nodeReviewReasons, parseNewQuery, selectedNodes } from '../../lib/new-workspace';

function node(overrides: Partial<StatsNode> = {}): StatsNode {
  return {
    name: 'validator / east', chainId: 2040, network: 'Net2040', ip: null, coinbase: null,
    clientType: 'geth', clientVersion: '1.0', blockNumber: 100, blockHash: null,
    peers: 0, pending: null, gasPrice: null, latencyMs: 0, active: true, syncing: false,
    mining: false, uptimePercent: null, propagationMs: null, lastCommitted: null,
    lat: null, lng: null, country: null, lastSeen: '2026-11-03T09:00:00Z', ...overrides,
  };
}
function summary(overrides: Partial<StatsNetworkSummary> = {}): StatsNetworkSummary {
  return { chainId: 2040, name: 'Net2040', nodeCount: 1, active: 1, syncing: 0,
    bestBlock: 102, avgBlockTime: null, avgPropagationMs: null, blocksFresh: true, ...overrides };
}

describe('new workspace routing and evidence boundaries', () => {
  it('isolates exact new namespace without claiming existing similar routes', () => {
    expect(['/new', '/new/nodes', '/new/pages'].every(isNewPath)).toBe(true);
    expect(['/', '/stats', '/old/stats', '/newer', '/news'].some(isNewPath)).toBe(false);
  });

  it('keeps only supported shareable filters and rejects ambiguous chain values', () => {
    for (const net of ['0', '-1', '2.5', '1e3', '9007199254740992', 'NaN']) {
      expect(parseNewQuery(`net=${net}`).net).toBe('all');
    }
    expect(parseNewQuery('?net=2040&q=%20validator%20&filter=review&tab=verify')).toEqual({
      net: 2040, q: ' validator ', filter: 'review', tab: 'verify',
    });
    expect(parseNewQuery({ net: ['51', '50'], filter: 'healthy', tab: 'fake' })).toEqual({
      net: 51, q: '', filter: 'all', tab: 'evidence',
    });
  });

  it('round-trips network, search and filter without escaping the new namespace', () => {
    const href = newHref('/nodes', { net: 2040, q: 'east / west', filter: 'unmeasured', tab: 'runbook' });
    expect(href).toBe('/new/nodes?net=2040&q=east+%2F+west&filter=unmeasured&tab=runbook');
    expect(newHref('/new/pages', { net: 'all' })).toBe('/new/pages');
    expect(parseNewQuery(newHref('/nodes', { q: 'east ' }).split('?')[1] ?? '').q).toBe('east ');
    expect(parseNewQuery(newHref('/nodes', { q: 'east west ' }).split('?')[1] ?? '').q).toBe('east west ');
    expect(newHref('/', {})).toBe('/new');
    expect(() => newHref('//attacker.example')).toThrow();
    expect(() => newHref('https://example.com')).toThrow();
    expect(() => newHref('../stats')).toThrow();
    expect(() => newHref('/new/%2e%2e/stats')).toThrow();
  });

  it('uses chain plus exact name for deep links and accepts decoded Next params', () => {
    const a = node({ name: 'east / 100% ? # 日本' });
    const b = node({ name: a.name, chainId: 50 });
    const key = nodeKey(a);
    expect(key).not.toContain('/');
    expect(findNode([b, a], key)).toBe(a);
    expect(findNode([b, a], decodeURIComponent(key))).toBe(a);
    expect(findNode([a], '%invalid')).toBeUndefined();
    expect(findNode([a], '[2040]')).toBeUndefined();
    expect(findNode([a], '[0,"east"]')).toBeUndefined();
  });

  it('does not compare heights across chains or against stale/unknown heads', () => {
    const n = node();
    expect(nodeReviewReasons(n, [summary({ chainId: 50, bestBlock: 1000000 })])).toEqual([]);
    expect(nodeReviewReasons(n, [summary({ blocksFresh: false })])).toEqual([]);
    expect(nodeReviewReasons(n, [summary({ blocksFresh: undefined })])).toEqual([]);
    expect(nodeReviewReasons(n, [summary()])).toEqual(['2 blocks behind observed head']);
    expect(nodeReviewReasons(node({ blockNumber: null }), [summary()])).toEqual([]);
    expect(nodeReviewReasons(node({ active: false }), [summary()])).toEqual(['No recent report']);
  });

  it('keeps genuine zero and false measurements separate from missing data', () => {
    expect(missingNodeFields(node())).toEqual([]);
    expect(missingNodeFields(node({ mining: null, peers: null, lastSeen: null }))).toEqual([
      'Peer count', 'Sealing state', 'Last report time',
    ]);
    expect(metricText(0, 'peers')).toBe('0 peers');
    expect(metricText(null)).toBe('Not measured');
    expect(metricText(NaN)).toBe('Not measured');
  });

  it('combines shareable filters without mutating source payload or using other-chain heads', () => {
    const data: StatsNodesPayload = {
      network: [summary(), summary({ chainId: 50, bestBlock: 2000000 })],
      nodes: [node(), node({ name: 'second', chainId: 50, network: 'mainnet' }), node({ name: 'missing', peers: null, blockNumber: 102 })],
    };
    const before = JSON.stringify(data);
    expect(selectedNodes(data, parseNewQuery('net=2040&filter=review')).map(n => n.name)).toEqual(['validator / east']);
    expect(selectedNodes(data, parseNewQuery('net=2040&filter=unmeasured')).map(n => n.name)).toEqual(['missing']);
    expect(selectedNodes(data, parseNewQuery('net=2040&q=GETH')).length).toBe(2);
    expect(selectedNodes(data, parseNewQuery('q=2040')).length).toBe(2);
    expect(selectedNodes(data, parseNewQuery('q=50')).map(n => n.name)).toEqual(['second']);
    expect(selectedNodes(data, parseNewQuery('q=%20validator%20%2F%20east%20')).map(n => n.name)).toEqual(['validator / east']);
    expect(selectedNodes(null, parseNewQuery(''))).toEqual([]);
    expect(JSON.stringify(data)).toBe(before);
  });
});
