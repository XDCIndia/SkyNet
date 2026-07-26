/**
 * Tests for issue #646 — operator attribution heuristics and
 * operator-weighted diversity (pure computation layer, no DB).
 */

import { describe, it, expect } from 'vitest';
import {
  attributeNodes,
  baseNodeName,
  clusterNodes,
  computeOperatorDiversity,
  ip24Prefix,
  normalizeAddress,
  normalizeNodeKey,
  slugify,
  validateAttributionInput,
  validateOperatorInput,
  type OperatorNodeInput,
  type StoredAttribution,
} from '@/lib/operator-attribution';

function node(partial: Partial<OperatorNodeInput> & { name: string }): OperatorNodeInput {
  return {
    coinbase: null,
    owner: null,
    ip: null,
    clientType: null,
    ...partial,
  };
}

const OWNER_A = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OWNER_B = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const COIN_A = '0xcccccccccccccccccccccccccccccccccccccccc';
const COIN_B = '0xdddddddddddddddddddddddddddddddddddddddd';

describe('normalization helpers (#646)', () => {
  it('normalizes node keys to trimmed lowercase', () => {
    expect(normalizeNodeKey('  XDC-Node-01 ')).toBe('xdc-node-01');
    expect(normalizeNodeKey(null)).toBe('');
  });

  it('normalizes xdc/0x addresses', () => {
    expect(normalizeAddress('XDC' + 'a'.repeat(40))).toBe('0x' + 'a'.repeat(40));
    expect(normalizeAddress('0xABC')).toBe('0xabc');
    expect(normalizeAddress('')).toBe('');
    expect(normalizeAddress(null)).toBe('');
  });

  it('slugifies display names', () => {
    expect(slugify('XDC Foundation')).toBe('xdc-foundation');
    expect(slugify('  ACME -- Hosting, Inc. ')).toBe('acme-hosting-inc');
    expect(slugify('!!!')).toBe('');
  });

  it('extracts IPv4 /24 prefixes and rejects non-IPv4 input', () => {
    expect(ip24Prefix('203.0.113.7')).toBe('203.0.113.0/24');
    expect(ip24Prefix('10.0.0.255')).toBe('10.0.0.0/24');
    expect(ip24Prefix('999.1.1.1')).toBeNull();
    expect(ip24Prefix('2001:db8::1')).toBeNull();
    expect(ip24Prefix('node.example.com')).toBeNull();
    expect(ip24Prefix(null)).toBeNull();
  });

  it('strips trailing numbering from node names', () => {
    expect(baseNodeName('xdc-node-03')).toBe('xdc-node');
    expect(baseNodeName('validator7')).toBe('validator');
    expect(baseNodeName('node_12')).toBe('node');
    expect(baseNodeName('12345')).toBeNull();
    expect(baseNodeName('ab-1')).toBeNull(); // base too short to be meaningful
    expect(baseNodeName(null)).toBeNull();
  });
});

describe('clusterNodes (#646)', () => {
  it('clusters nodes sharing a registration address', () => {
    const clusters = clusterNodes([
      node({ name: 'a-1', owner: OWNER_A }),
      node({ name: 'a-2', owner: OWNER_A }),
      node({ name: 'b-1', owner: OWNER_B }),
    ]);
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.source).toBe('registration_address');
    expect(clusters[0]!.key).toBe(`registration:${OWNER_A}`);
    expect(clusters[0]!.nodeKeys.sort()).toEqual(['a-1', 'a-2']);
  });

  it('clusters nodes sharing a coinbase', () => {
    const clusters = clusterNodes([
      node({ name: 'n1', coinbase: COIN_A }),
      node({ name: 'n2', coinbase: COIN_A.toUpperCase().replace('0X', '0x') }),
      node({ name: 'n3', coinbase: COIN_B }),
    ]);
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.source).toBe('coinbase');
    expect(clusters[0]!.nodeKeys.sort()).toEqual(['n1', 'n2']);
  });

  it('ignores the zero address as a clustering key', () => {
    const zero = '0x0000000000000000000000000000000000000000';
    const clusters = clusterNodes([
      node({ name: 'z1', coinbase: zero }),
      node({ name: 'z2', coinbase: zero }),
    ]);
    expect(clusters).toHaveLength(0);
  });

  it('clusters by /24 + client + name base only when all three match', () => {
    const clusters = clusterNodes([
      node({ name: 'rpc-1', ip: '203.0.113.7', clientType: 'XDC' }),
      node({ name: 'rpc-2', ip: '203.0.113.9', clientType: 'xdc' }),
      // different /24
      node({ name: 'rpc-3', ip: '203.0.114.7', clientType: 'xdc' }),
      // different client
      node({ name: 'rpc-4', ip: '203.0.113.10', clientType: 'besu' }),
      // different name base
      node({ name: 'full-1', ip: '203.0.113.11', clientType: 'xdc' }),
    ]);
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.source).toBe('ip_heuristic');
    expect(clusters[0]!.nodeKeys.sort()).toEqual(['rpc-1', 'rpc-2']);
  });

  it('applies heuristics in priority order and claims each node once', () => {
    const clusters = clusterNodes([
      node({ name: 'a-1', owner: OWNER_A, coinbase: COIN_A }),
      node({ name: 'a-2', owner: OWNER_A, coinbase: COIN_A }),
      node({ name: 'a-3', owner: null, coinbase: COIN_A }),
    ]);
    // a-1/a-2 are claimed by the registration cluster; the coinbase
    // cluster then only has a-3 left (singleton → no cluster).
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.source).toBe('registration_address');
  });
});

describe('attributeNodes (#646)', () => {
  const manual: StoredAttribution[] = [
    {
      nodeKey: 'a-1',
      operatorSlug: 'acme',
      operatorName: 'ACME Hosting',
      source: 'manual',
      confidence: 1,
      note: null,
    },
  ];

  it('applies manual attributions with source=manual', () => {
    const result = attributeNodes([node({ name: 'A-1' })], manual);
    expect(result).toEqual([
      {
        nodeKey: 'a-1',
        operator: 'acme',
        operatorName: 'ACME Hosting',
        registered: true,
        source: 'manual',
        clusterKey: null,
      },
    ]);
  });

  it('propagates a manual attribution across its heuristic cluster', () => {
    const result = attributeNodes(
      [node({ name: 'a-1', owner: OWNER_A }), node({ name: 'a-2', owner: OWNER_A })],
      manual,
    );
    const a2 = result.find(r => r.nodeKey === 'a-2')!;
    expect(a2.operator).toBe('acme');
    expect(a2.operatorName).toBe('ACME Hosting');
    expect(a2.registered).toBe(true);
    expect(a2.source).toBe('registration_address');
    expect(a2.clusterKey).toBe(`registration:${OWNER_A}`);
  });

  it('labels unregistered clusters as pseudo-operators', () => {
    const result = attributeNodes(
      [node({ name: 'x-1', coinbase: COIN_A }), node({ name: 'x-2', coinbase: COIN_A })],
      [],
    );
    for (const r of result) {
      expect(r.operator).toBe(`coinbase:${COIN_A}`);
      expect(r.registered).toBe(false);
      expect(r.source).toBe('coinbase');
    }
  });

  it('leaves unclusterable nodes unattributed', () => {
    const result = attributeNodes([node({ name: 'lonely' })], []);
    expect(result[0]!.operator).toBeNull();
    expect(result[0]!.source).toBeNull();
  });

  it('manual attribution wins over clustering for the attributed node', () => {
    const result = attributeNodes(
      [
        node({ name: 'a-1', owner: OWNER_A }),
        node({ name: 'a-2', owner: OWNER_A }),
        node({ name: 'a-3', owner: OWNER_A }),
      ],
      manual,
    );
    const a1 = result.find(r => r.nodeKey === 'a-1')!;
    expect(a1.source).toBe('manual');
    expect(a1.clusterKey).toBeNull();
  });
});

describe('computeOperatorDiversity (#646)', () => {
  it('computes HHI, Nakamoto coefficient, and top share over operators', () => {
    // acme runs 5 nodes, foundation 3, beta 2 → shares .5/.3/.2.
    const attributions = attributeNodes(
      [
        ...Array.from({ length: 5 }, (_, i) => node({ name: `acme-${i + 1}`, owner: OWNER_A })),
        ...Array.from({ length: 3 }, (_, i) => node({ name: `fdn-${i + 1}`, owner: OWNER_B })),
        node({ name: 'beta-1', coinbase: COIN_A }),
        node({ name: 'beta-2', coinbase: COIN_A }),
      ],
      [
        {
          nodeKey: 'acme-1',
          operatorSlug: 'acme',
          operatorName: 'ACME',
          source: 'manual',
          confidence: 1,
          note: null,
        },
      ],
    );
    const report = computeOperatorDiversity(attributions);

    expect(report.totalNodes).toBe(10);
    expect(report.attributedCount).toBe(10);
    expect(report.unattributedCount).toBe(0);
    expect(report.operatorCount).toBe(3);
    expect(report.hhi).toBeCloseTo(0.38, 3); // .25 + .09 + .04
    expect(report.nakamotoCoefficient).toBe(1); // acme alone holds 50% > 1/3
    expect(report.topOperator).toEqual({
      key: 'acme',
      name: 'ACME',
      nodeCount: 5,
      share: 0.5,
    });

    const acme = report.operators.find(o => o.key === 'acme')!;
    expect(acme.registered).toBe(true);
    expect(acme.sources).toEqual({ manual: 1, registration_address: 4 });
  });

  it('excludes unattributed nodes from concentration but reports them', () => {
    const report = computeOperatorDiversity(
      attributeNodes(
        [node({ name: 'x-1', coinbase: COIN_A }), node({ name: 'x-2', coinbase: COIN_A }), node({ name: 'solo' })],
        [],
      ),
    );
    expect(report.totalNodes).toBe(3);
    expect(report.attributedCount).toBe(2);
    expect(report.unattributedCount).toBe(1);
    expect(report.unattributedShare).toBeCloseTo(0.333, 3);
    expect(report.operatorCount).toBe(1);
    expect(report.hhi).toBe(1); // single operator holds all attributed nodes
  });

  it('returns an empty report when no nodes exist', () => {
    const report = computeOperatorDiversity([]);
    expect(report.totalNodes).toBe(0);
    expect(report.operatorCount).toBe(0);
    expect(report.hhi).toBe(0);
    expect(report.nakamotoCoefficient).toBe(0);
    expect(report.topOperator).toBeNull();
    expect(report.operators).toEqual([]);
  });
});

describe('input validation (#646)', () => {
  it('accepts a valid operator and derives the slug', () => {
    const result = validateOperatorInput({ name: 'ACME Hosting', website: 'https://acme.example' });
    expect(result.valid).toBe(true);
    expect(result.value).toEqual({
      slug: 'acme-hosting',
      name: 'ACME Hosting',
      website: 'https://acme.example',
      contact: null,
    });
  });

  it('rejects invalid operator input', () => {
    expect(validateOperatorInput(null as any).valid).toBe(false);
    expect(validateOperatorInput({}).valid).toBe(false);
    expect(validateOperatorInput({ name: '!!!' }).valid).toBe(false); // empty slug
    expect(validateOperatorInput({ name: 'ok', website: 'ftp://x' }).valid).toBe(false);
    expect(validateOperatorInput({ name: 'ok', contact: 42 }).valid).toBe(false);
  });

  it('accepts a valid manual attribution', () => {
    const result = validateAttributionInput({
      nodeKey: ' XDC-Node-01 ',
      operator: 'ACME Hosting',
      note: 'claimed by ops',
    });
    expect(result.valid).toBe(true);
    expect(result.value).toEqual({
      nodeKey: 'xdc-node-01',
      operatorSlug: 'acme-hosting',
      note: 'claimed by ops',
    });
  });

  it('rejects invalid attribution input', () => {
    expect(validateAttributionInput({}).valid).toBe(false);
    expect(validateAttributionInput({ nodeKey: 'n' }).valid).toBe(false);
    expect(validateAttributionInput({ nodeKey: 'n', operator: '!!!' }).valid).toBe(false);
  });
});
